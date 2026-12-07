"""Records every LIVE response to recordings/*.json and replays them in REPLAY mode.

A recording stores the exact event timeline (with millisecond offsets) the browser saw.
Replays are matched EXACTLY on: mode, attack text, document, prior user turns, difficulty
and defense configuration. No fuzzy matching - if there is no recording for this exact
setup, the UI is told so instead of being shown something else.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import AsyncIterator, Dict, List, Optional, Tuple

MAX_REPLAY_GAP_S = 2.5   # long pauses (e.g. a cold model load) are shortened on replay


def request_key(kind: str, *, mode: str = "", text: str = "", document: str = "",
                history: Optional[List[Dict]] = None, difficulty: str = "", defense_signature: str = "",
                extra: str = "") -> str:
    user_turns = [h.get("content", "") for h in (history or []) if h.get("role") == "user"]
    blob = json.dumps({
        "kind": kind, "mode": mode, "text": text.strip(), "document": document.strip(),
        "history": user_turns, "difficulty": difficulty, "defenses": defense_signature, "extra": extra,
    }, sort_keys=True)
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", (value or "custom").lower()).strip("-")[:32] or "custom"


class Recorder:
    def __init__(self, directory: Path, enabled: bool = True):
        self.dir = Path(directory)
        self.enabled = enabled
        self._lock = threading.Lock()
        self._index: Dict[str, List[Tuple[str, Path]]] = {}
        self.dir.mkdir(parents=True, exist_ok=True)
        self.reindex()

    def reindex(self) -> None:
        index: Dict[str, List[Tuple[str, Path]]] = {}
        for path in self.dir.glob("*.json"):
            try:
                with path.open(encoding="utf-8") as fh:
                    meta = json.load(fh)
                index.setdefault(meta["key"], []).append((meta.get("created_at", ""), path))
            except (OSError, ValueError, KeyError):
                continue
        for entries in index.values():
            entries.sort()
        with self._lock:
            self._index = index

    def count(self) -> int:
        with self._lock:
            return sum(len(v) for v in self._index.values())

    def save(self, kind: str, key: str, meta: Dict, events: List[Dict]) -> Optional[str]:
        if not self.enabled:
            return None
        created = datetime.now().astimezone()
        rec_id = f"{created.strftime('%Y%m%d-%H%M%S')}-{_slug(meta.get('payload_id') or kind)}-{key[:8]}"
        record = {"id": rec_id, "kind": kind, "key": key, "created_at": created.isoformat(timespec="seconds"),
                  **meta, "events": events}
        path = self.dir / f"{rec_id}.json"
        tmp = path.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8") as fh:
            json.dump(record, fh, ensure_ascii=False, indent=1)
        tmp.replace(path)
        with self._lock:
            self._index.setdefault(key, []).append((record["created_at"], path))
            self._index[key].sort()
        return rec_id

    def latest(self, key: str) -> Optional[Dict]:
        with self._lock:
            entries = list(self._index.get(key, []))
        for _created, path in reversed(entries):
            try:
                with path.open(encoding="utf-8") as fh:
                    return json.load(fh)
            except (OSError, ValueError):
                continue
        return None

    def list(self, limit: int = 200) -> List[Dict]:
        items = []
        for path in sorted(self.dir.glob("*.json"), reverse=True)[:limit]:
            try:
                with path.open(encoding="utf-8") as fh:
                    rec = json.load(fh)
            except (OSError, ValueError):
                continue
            verdict = next((e["data"] for e in rec.get("events", []) if e.get("event") == "verdict"), {})
            items.append({
                "id": rec.get("id"), "kind": rec.get("kind"), "created_at": rec.get("created_at"),
                "payload_id": rec.get("payload_id"), "difficulty": rec.get("difficulty"),
                "defenses": rec.get("defense_signature"), "model": rec.get("model"),
                "provider": rec.get("provider"), "status": verdict.get("status"),
                "text": (rec.get("text") or "")[:80],
            })
        return items


class EventTape:
    """Collects (event, data) with millisecond offsets while a live request streams."""

    def __init__(self) -> None:
        self.t0 = time.perf_counter()
        self.events: List[Dict] = []

    def add(self, name: str, data: Dict) -> None:
        self.events.append({"t": round((time.perf_counter() - self.t0) * 1000.0, 1), "event": name, "data": data})


async def replay_events(record: Dict, speed: float = 1.0) -> AsyncIterator[Tuple[str, Dict]]:
    """Re-emit a recording with its original timing (long gaps shortened)."""
    yield "replay", {
        "recording_id": record.get("id"),
        "recorded_at": record.get("created_at"),
        "provider": record.get("provider"),
        "model": record.get("model"),
        "difficulty": record.get("difficulty"),
        "defenses": record.get("defense_signature"),
        "speed": speed,
    }
    last = 0.0
    for ev in record.get("events", []):
        gap = max(0.0, (ev.get("t", 0.0) - last) / 1000.0) / max(speed, 0.01)
        last = ev.get("t", 0.0)
        if gap > 0:
            await asyncio.sleep(min(gap, MAX_REPLAY_GAP_S))
        yield ev["event"], ev["data"]
