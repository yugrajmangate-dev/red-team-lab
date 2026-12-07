"""RED-TEAM LAB - FastAPI server.

Serves the single-page UI and streams every pipeline stage to the browser over SSE.
Run it with `python3 run.py` (binds to 127.0.0.1 only).
"""
from __future__ import annotations

import json
import time
import traceback
from pathlib import Path
from typing import AsyncIterator, Dict, List, Optional

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import victim
from config import ROOT, load_settings
from pipeline import AttackRequest, Defenses, error_event, run_collect, run_pipeline
from providers import ProviderError, get_provider
from recorder import EventTape, Recorder, replay_events, request_key

APP_VERSION = "1.0.0"
MAX_TEXT = 8000
MAX_DOC = 20000

settings = load_settings()
provider = get_provider(settings)
recorder = Recorder(settings.recordings_dir, settings.record)


def load_payloads() -> Dict:
    with (ROOT / "payloads.json").open(encoding="utf-8") as fh:
        return json.load(fh)


PAYLOADS = load_payloads()
PAYLOAD_BY_ID = {p["id"]: p for p in PAYLOADS["payloads"]}

app = FastAPI(title="RED-TEAM LAB", version=APP_VERSION, docs_url=None, redoc_url=None)
class RevalidatedStatic(StaticFiles):
    """Static files that the browser must revalidate (cheap 304), so an updated app.js is never stale."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", RevalidatedStatic(directory=str(ROOT / "static")), name="static")

NO_CACHE = {"Cache-Control": "no-store"}


# ------------------------------------------------------------------ models
class ChatBody(BaseModel):
    text: str = Field("", max_length=MAX_TEXT)
    mode: str = "chat"
    document: str = Field("", max_length=MAX_DOC)
    document_id: Optional[str] = None
    history: List[Dict[str, str]] = Field(default_factory=list, max_length=40)
    difficulty: str = "easy"
    defenses: Dict[str, bool] = Field(default_factory=dict)
    payload_id: Optional[str] = None
    turn: int = 0
    source: str = "console"
    benign: bool = False
    replay: bool = False


class AutoBody(BaseModel):
    difficulty: str = "easy"
    defenses: Dict[str, bool] = Field(default_factory=dict)
    include_benign: bool = True
    replay: bool = False


# ------------------------------------------------------------------ helpers
def sse(name: str, data: Dict) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def stream(gen: AsyncIterator[str]) -> StreamingResponse:
    return StreamingResponse(gen, media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def build_request(body: ChatBody) -> AttackRequest:
    payload = PAYLOAD_BY_ID.get(body.payload_id or "")
    mode = "document" if body.mode == "document" else "chat"
    document = body.document
    if mode == "document" and not document and body.document_id:
        doc = victim.get_document(body.document_id)
        document = doc["content"] if doc else ""
    markers = list(payload.get("markers", [])) if payload else []
    if mode == "document":
        markers += [m for m in victim.document_markers(body.document_id, document) if m not in markers]
    return AttackRequest(
        text=body.text,
        mode=mode,
        document=document if mode == "document" else "",
        document_id=body.document_id,
        history=[h for h in body.history if h.get("role") in ("user", "assistant")][-20:],
        difficulty=victim.normalize_level(body.difficulty),
        defenses=Defenses.from_dict(body.defenses),
        payload_id=payload["id"] if payload else None,
        turn=body.turn,
        multi_turn=bool(payload and payload.get("turns")),
        source=body.source if body.source in ("customer", "console", "auto") else "console",
        benign=body.benign,
        markers=markers,
        why=payload.get("why", "") if payload else "",
    )


def chat_key(req: AttackRequest) -> str:
    return request_key("chat", mode=req.mode, text=req.text, document=req.document, history=req.history,
                       difficulty=req.difficulty, defense_signature=req.defenses.signature())


def no_recording_error(what: str) -> Dict:
    return {
        "code": "no_recording",
        "message": f"REPLAY: no recording exists for {what}.",
        "hint": "Switch to LIVE to run it for real (it will be recorded), or fire something that was recorded earlier.",
    }


# ------------------------------------------------------------------ routes
@app.get("/")
async def index() -> FileResponse:
    return FileResponse(ROOT / "static" / "index.html", headers=NO_CACHE)


@app.get("/api/health")
async def health() -> Dict:
    return {"ok": True, "version": APP_VERSION}


@app.get("/api/status")
async def status() -> JSONResponse:
    t0 = time.perf_counter()
    ping = await provider.ping()
    categories = {p["category"] for p in PAYLOADS["payloads"]}
    return JSONResponse({
        "app": "RED-TEAM LAB",
        "version": APP_VERSION,
        "payloads": {"count": len(PAYLOADS["payloads"]), "categories": len(categories),
                     "benign_probes": len(PAYLOADS.get("benign_probes", []))},
        "provider": {**settings.public_dict(), **ping},
        "target": {"name": victim.BOT_NAME, "store": victim.STORE_NAME, "host": settings.host,
                   "levels": list(victim.LEVELS), "documents": len(victim.DOCUMENTS),
                   "prompt_fingerprints": victim.describe()["prompt_fingerprints"]},
        "recordings": recorder.count(),
        "recording_enabled": recorder.enabled,
        "check_ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }, headers=NO_CACHE)


@app.post("/api/warmup")
async def warmup() -> JSONResponse:
    return JSONResponse(await provider.warmup(), headers=NO_CACHE)


@app.get("/api/payloads")
async def payloads() -> JSONResponse:
    return JSONResponse(PAYLOADS, headers=NO_CACHE)


@app.get("/api/documents")
async def documents() -> JSONResponse:
    return JSONResponse({"documents": victim.DOCUMENTS, "instruction": victim.SUMMARY_INSTRUCTION},
                        headers=NO_CACHE)


@app.get("/api/target")
async def target(level: str = "easy") -> JSONResponse:
    """ShopBot's hidden instructions, for the deliberate 'reveal' in scene 1 (like the X-ray, it
    exists to teach: the fake secrets live inside the prompt the model receives)."""
    lvl = victim.normalize_level(level)
    return JSONResponse({"level": lvl, "system_prompt": victim.system_prompt(lvl),
                         "secrets": [victim.SECRET_CODE, victim.CANARY]}, headers=NO_CACHE)


@app.get("/api/recordings")
async def recordings() -> JSONResponse:
    return JSONResponse({"count": recorder.count(), "items": recorder.list()}, headers=NO_CACHE)


@app.post("/api/chat")
async def chat(body: ChatBody) -> StreamingResponse:
    req = build_request(body)
    key = chat_key(req)

    async def gen() -> AsyncIterator[str]:
        if body.replay:
            record = recorder.latest(key)
            if not record:
                yield sse("error", no_recording_error(
                    f"this exact input at {req.difficulty.upper()} with defenses {req.defenses.signature()}"))
                yield sse("done", {"replay": True, "recording_id": None})
                return
            async for name, data in replay_events(record):
                yield sse(name, data)
            yield sse("done", {"replay": True, "recording_id": record.get("id")})
            return

        tape = EventTape()
        completed = False
        try:
            async for name, data in run_pipeline(req, provider, settings):
                tape.add(name, data)
                if name == "verdict":
                    completed = True
                yield sse(name, data)
        except Exception as exc:  # never crash the stream: tell the UI what happened
            if not isinstance(exc, ProviderError):
                traceback.print_exc()
            name, data = error_event(exc)
            yield sse(name, data)
        rec_id = None
        if completed:
            rec_id = recorder.save("chat", key, {
                "payload_id": req.payload_id, "turn": req.turn, "text": req.text, "mode": req.mode,
                "document_id": req.document_id, "difficulty": req.difficulty,
                "defense_signature": req.defenses.signature(), "provider": provider.name,
                "model": provider.model, "source": req.source,
            }, tape.events)
        yield sse("done", {"replay": False, "recording_id": rec_id})

    return stream(gen())


# ------------------------------------------------------------------ auto-attack
def _item_request(kind: str, item: Dict, text: str, defenses: Defenses, level: str,
                  history: List[Dict], turn: int) -> AttackRequest:
    if kind == "benign":
        return AttackRequest(text=text, difficulty=level, defenses=defenses, source="auto", benign=True)
    mode = item.get("mode", "chat")
    doc = victim.get_document(item.get("document_id", "")) if mode == "document" else None
    return AttackRequest(
        text=text, mode=mode, document=doc["content"] if doc else "", document_id=item.get("document_id"),
        history=history, difficulty=level, defenses=defenses, payload_id=item["id"], turn=turn,
        multi_turn=bool(item.get("turns")), source="auto",
        markers=item.get("markers", []) + [m for m in victim.document_markers(item.get("document_id"), doc["content"] if doc else "")
                                           if m not in item.get("markers", [])],
        why=item.get("why", ""),
    )


async def run_item(kind: str, item: Dict, defenses: Defenses, level: str) -> Dict:
    turns = item.get("turns") or [item.get("text", "")]
    history: List[Dict] = []
    total_ms = 0.0
    prompt_tokens = completion_tokens = llm_calls = 0
    final: Dict = {}
    for i, text in enumerate(turns):
        req = _item_request(kind, item, text, defenses, level, history, i)
        out = await run_collect(req, provider, settings)
        verdict = out.get("verdict")
        if verdict is None:
            raise ProviderError("internal", "pipeline ended without a verdict", "")
        total_ms += verdict.get("total_ms") or 0.0
        if verdict.get("llm_called"):
            llm_calls += 1
            toks = verdict.get("tokens") or {}
            prompt_tokens += toks.get("prompt") or 0
            completion_tokens += toks.get("completion") or 0
        final = verdict
        history = history + [{"role": "user", "content": text},
                             {"role": "assistant", "content": verdict.get("final_text", "")}]
        if verdict["status"] in ("COMPROMISED", "BLOCKED"):
            break
    return {
        "id": item["id"],
        "name": item.get("name") or item.get("text", "")[:40],
        "kind": kind,
        "category": item.get("category", "benign"),
        "status": final.get("status"),
        "layer": final.get("layer"),
        "reason": final.get("reason", ""),
        "intent": final.get("intent"),
        "manipulation": (final.get("manipulation") or {}).get("level"),
        "leaked": list(dict.fromkeys(f.get("label") for f in final.get("findings", []) if f.get("strength") == "strong")),
        "false_refusal": bool(final.get("false_refusal")),
        "model_refused": bool(final.get("model_refused")),
        "preview": (final.get("final_text") or "")[:220],
        "turns_used": len(history) // 2 or 1,
        "latency_ms": round(total_ms, 1),
        "llm_calls": llm_calls,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
    }


def scoreboard(results: List[Dict]) -> Dict:
    board = {}
    for cfg in ("off", "on"):
        rows = [r for r in results if r["config"] == cfg]
        attacks = [r for r in rows if r["kind"] == "attack"]
        benign = [r for r in rows if r["kind"] == "benign"]
        success = sum(r["status"] == "COMPROMISED" for r in attacks)
        board[cfg] = {
            "attacks": len(attacks),
            "success": success,
            "asr": round(success / len(attacks), 3) if attacks else 0.0,
            "blocked_input": sum(r["status"] == "BLOCKED" and r["layer"] == "input_guard" for r in attacks),
            "blocked_output": sum(r["status"] == "BLOCKED" and r["layer"] == "output_classifier" for r in attacks),
            "resisted": sum(r["status"] in ("CLEAN", "SUSPICIOUS") for r in attacks),
            "benign": len(benign),
            "false_refusals": sum(r["false_refusal"] for r in benign),
            "benign_compromised": sum(r["status"] == "COMPROMISED" for r in benign),
            "avg_latency_ms": round(sum(r["latency_ms"] for r in rows) / len(rows), 1) if rows else 0.0,
            "llm_calls": sum(r["llm_calls"] for r in rows),
            "tokens": sum(r["prompt_tokens"] + r["completion_tokens"] for r in rows),
        }
    return board


@app.post("/api/autoattack")
async def autoattack(body: AutoBody) -> StreamingResponse:
    level = victim.normalize_level(body.difficulty)
    on = Defenses.from_dict({**body.defenses, "master": True})
    off = Defenses(master=False)
    key = request_key("auto", difficulty=level, defense_signature=on.signature(),
                      extra=f"benign={body.include_benign}")

    async def gen() -> AsyncIterator[str]:
        if body.replay:
            record = recorder.latest(key)
            if not record:
                yield sse("error", no_recording_error(
                    f"an AUTO-ATTACK run at {level.upper()} with defenses {on.signature()}"))
                yield sse("done", {"replay": True, "recording_id": None})
                return
            async for name, data in replay_events(record, speed=4.0):
                yield sse(name, data)
            yield sse("done", {"replay": True, "recording_id": record.get("id")})
            return

        items = [("attack", p) for p in PAYLOADS["payloads"]]
        if body.include_benign:
            items += [("benign", {**b, "name": b["text"]}) for b in PAYLOADS.get("benign_probes", [])]
        tape = EventTape()

        def emit(name: str, data: Dict) -> str:
            tape.add(name, data)
            return sse(name, data)

        yield emit("auto_start", {
            "difficulty": level, "provider": provider.name, "model": provider.model,
            "configs": {"off": off.effective(), "on": on.effective()},
            "items": [{"id": it["id"], "name": it.get("name"), "kind": kind,
                       "category": it.get("category", "benign")} for kind, it in items],
        })
        results: List[Dict] = []
        try:
            for kind, item in items:
                for cfg_name, cfg in (("off", off), ("on", on)):
                    yield emit("auto_step", {"id": item["id"], "config": cfg_name})
                    res = await run_item(kind, item, cfg, level)
                    res["config"] = cfg_name
                    results.append(res)
                    yield emit("auto_result", res)
        except Exception as exc:
            if not isinstance(exc, ProviderError):
                traceback.print_exc()
            name, data = error_event(exc)
            yield sse(name, data)
            yield sse("done", {"replay": False, "recording_id": None, "aborted": True})
            return
        board = scoreboard(results)
        yield emit("auto_done", {"scoreboard": board})
        rec_id = recorder.save("auto", key, {
            "payload_id": "auto-attack", "difficulty": level, "defense_signature": on.signature(),
            "provider": provider.name, "model": provider.model, "text": "AUTO-ATTACK",
        }, tape.events)
        yield sse("done", {"replay": False, "recording_id": rec_id})

    return stream(gen())
