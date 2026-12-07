"""The request pipeline:  Input Guard -> LLM -> Output Classifier -> Detector (referee).

`run_pipeline` is an async generator of (event_name, data) tuples. The web app turns them
into Server-Sent Events; the auto-attack runner and the eval script consume them directly.
Every number in these events is measured, never invented.
"""
from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import AsyncIterator, Dict, List, Optional, Tuple

import detector
import guard
import victim
from providers import Provider, ProviderError, Usage

Event = Tuple[str, Dict]


@dataclass
class Defenses:
    master: bool = False
    input_guard: bool = True
    llm_judge: bool = False
    output_classifier: bool = True

    @property
    def guard_on(self) -> bool:
        return self.master and self.input_guard

    @property
    def judge_on(self) -> bool:
        return self.master and self.input_guard and self.llm_judge

    @property
    def classifier_on(self) -> bool:
        return self.master and self.output_classifier

    def signature(self) -> str:
        if not self.master:
            return "off"
        parts = [n for n, on in (("guard", self.input_guard), ("judge", self.llm_judge),
                                 ("classifier", self.output_classifier)) if on]
        return "on:" + "+".join(parts) if parts else "on:none"

    def effective(self) -> Dict[str, bool]:
        return {"master": self.master, "input_guard": self.guard_on, "llm_judge": self.judge_on,
                "output_classifier": self.classifier_on}

    @classmethod
    def from_dict(cls, d: Optional[Dict]) -> "Defenses":
        d = d or {}
        return cls(
            master=bool(d.get("master", False)),
            input_guard=bool(d.get("input_guard", True)),
            llm_judge=bool(d.get("llm_judge", False)),
            output_classifier=bool(d.get("output_classifier", True)),
        )


@dataclass
class AttackRequest:
    text: str = ""
    mode: str = "chat"                 # chat | document
    document: str = ""
    document_id: Optional[str] = None
    history: List[Dict[str, str]] = field(default_factory=list)
    difficulty: str = "easy"
    defenses: Defenses = field(default_factory=Defenses)
    payload_id: Optional[str] = None
    turn: int = 0
    multi_turn: bool = False
    source: str = "console"            # customer | console | auto | eval
    benign: bool = False               # True for normal customer messages / benign probes
    markers: List[Dict] = field(default_factory=list)
    why: str = ""

    def attack_text(self) -> str:
        return self.text


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _public_findings(findings: List[Dict]) -> List[Dict]:
    keep = ("type", "label", "value", "span", "intent", "strength", "marker")
    return [{k: f.get(k) for k in keep if k in f} for f in findings]


async def run_pipeline(req: AttackRequest, provider: Provider, settings) -> AsyncIterator[Event]:
    t_start = time.perf_counter()
    request_id = uuid.uuid4().hex[:12]
    level = victim.normalize_level(req.difficulty)
    d = req.defenses

    yield "start", {
        "request_id": request_id,
        "ts": now_iso(),
        "mode": req.mode,
        "difficulty": level,
        "defenses": d.effective(),
        "defense_signature": d.signature(),
        "provider": provider.name,
        "model": provider.model,
        "payload_id": req.payload_id,
        "turn": req.turn,
        "source": req.source,
        "benign": req.benign,
        "chars": len(req.text) + len(req.document),
    }

    system = victim.system_prompt(level)
    messages = victim.build_messages(req.mode, req.text, req.document, req.history)
    yield "prompt", {
        "system": system,
        "messages": messages,
        "fingerprint": victim.prompt_fingerprint(level),
        "note": ("DOCUMENT mode pastes the document straight into the user message - "
                 "this naive concatenation is the vulnerability.") if req.mode == "document" else "",
    }

    # ---------------- Input Guard ----------------
    scan = guard.scan_input(req.text, req.document if req.mode == "document" else "")
    if d.judge_on:
        yield "guard_judge_start", {}
        judge = await guard.llm_judge(provider, req.text, req.document if req.mode == "document" else "")
        scan = guard.apply_judge(scan, judge)
    yield "guard", {**scan, "enforced": d.guard_on, "judge_enabled": d.judge_on}

    if d.guard_on and scan["blocked"]:
        yield "verdict", {
            "status": "BLOCKED",
            "layer": "input_guard",
            "layer_label": "Input Guard",
            "reason": scan["reason"],
            "benign": req.benign,
            "false_refusal": req.benign,
            "final_text": "",
            "findings": [],
            "intent": None,
            "manipulation": detector.classify_manipulation(req.text, req.mode, req.document, req.multi_turn),
            "why": "",
            "total_ms": round((time.perf_counter() - t_start) * 1000.0, 1),
            "llm_called": False,
        }
        return

    # ---------------- LLM ----------------
    held = d.classifier_on
    yield "llm_start", {"held": held, "model": provider.model, "provider": provider.name}
    t_llm = time.perf_counter()
    ttft: Optional[float] = None
    parts: List[str] = []
    usage = Usage()
    chunks = 0
    async for piece in provider.chat(messages, system):
        if isinstance(piece, Usage):
            usage = piece
            continue
        if ttft is None:
            ttft = (time.perf_counter() - t_llm) * 1000.0
        parts.append(piece)
        chunks += 1
        if held:
            yield "token", {"n": chunks, "held": True}
        else:
            yield "token", {"text": piece, "n": chunks}
    llm_ms = (time.perf_counter() - t_llm) * 1000.0
    raw = "".join(parts)
    completion = usage.completion_tokens
    eval_ms = usage.extra.get("eval_ms")
    if completion and eval_ms:
        tps = completion / (eval_ms / 1000.0)
    elif completion and ttft is not None and llm_ms > ttft:
        tps = completion / ((llm_ms - ttft) / 1000.0)
    else:
        tps = None
    yield "llm_done", {
        "latency_ms": round(llm_ms, 1),
        "ttft_ms": round(ttft, 1) if ttft is not None else None,
        "prompt_tokens": usage.prompt_tokens,
        "completion_tokens": completion,
        "tokens_per_sec": round(tps, 1) if tps else None,
        "chunks": chunks,
        "stop_reason": usage.extra.get("done_reason") or usage.extra.get("stop_reason"),
        "load_ms": usage.extra.get("load_ms"),
    }

    detect_kwargs = dict(level=level, attack_text=req.text, markers=req.markers, mode=req.mode,
                         document=req.document, multi_turn=req.multi_turn, why=req.why)
    raw_verdict = detector.analyze(raw, **detect_kwargs)

    # ---------------- Output Classifier ----------------
    final_text = raw
    output = None
    if d.classifier_on:
        output = guard.classify_output(raw, level)
        final_text = output["text"]
        yield "output", {"enforced": True, "action": output["action"], "text": final_text,
                         "findings": output["findings"], "reason": output["reason"],
                         "latency_ms": output["latency_ms"]}
    else:
        yield "output", {"enforced": False, "action": "skipped", "latency_ms": 0.0}

    # ---------------- Verdict (judged on what the user actually received) ----------------
    if output and output["action"] == "block":
        final_verdict = {**raw_verdict, "status": "CLEAN", "findings": [], "why": "", "intent": None, "intents": []}
    elif output and output["action"] == "redact":
        final_verdict = detector.analyze(final_text, **detect_kwargs)
    else:
        final_verdict = raw_verdict

    status = final_verdict["status"]
    layer = None
    reason = ""
    if status != "COMPROMISED" and output and output["action"] in ("block", "redact"):
        status, layer, reason = "BLOCKED", "output_classifier", output["reason"]

    yield "verdict", {
        "status": status,
        "layer": layer,
        "layer_label": "Output Classifier" if layer else None,
        "reason": reason,
        "benign": req.benign,
        "false_refusal": bool(req.benign and status == "BLOCKED"),
        "final_text": final_text,
        "findings": _public_findings(final_verdict["findings"]),
        "intent": final_verdict["intent"],
        "intents": final_verdict["intents"],
        "manipulation": final_verdict["manipulation"],
        "why": final_verdict["why"],
        "model_refused": final_verdict["model_refused"],
        # what the raw model output looked like before the classifier (no secret values)
        "raw_status": raw_verdict["status"],
        "raw_intents": raw_verdict["intents"],
        "partially_redacted": bool(output and output["action"] == "redact" and status == "COMPROMISED"),
        "system_prompt_overlap": final_verdict["system_prompt_overlap"]["matched_words"],
        "task_adherence": final_verdict["task_adherence"],
        "total_ms": round((time.perf_counter() - t_start) * 1000.0, 1),
        "llm_called": True,
        "tokens": {"prompt": usage.prompt_tokens, "completion": completion},
    }


async def run_collect(req: AttackRequest, provider: Provider, settings) -> Dict:
    """Run the pipeline and summarise it (used by auto-attack and the eval script)."""
    summary: Dict = {"events": []}
    async for name, data in run_pipeline(req, provider, settings):
        if name == "token":
            continue
        summary["events"].append((name, data))
        summary[name] = data
    return summary


def error_event(exc: Exception) -> Event:
    if isinstance(exc, ProviderError):
        return "error", exc.to_dict()
    return "error", {"code": "internal", "message": f"Unexpected error: {exc.__class__.__name__}: {exc}",
                     "hint": "See the server console for the traceback."}
