"""Configuration loaded from .env (and real environment variables, which win).

A tiny built-in .env parser keeps the dependency list short.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional

ROOT = Path(__file__).resolve().parent

DEFAULT_MODELS = {
    "ollama": "llama3.2:3b",
    "anthropic": "claude-haiku-5-5",
    "openai": "gpt-4o-mini",
    "gemini": "gemini-2.5-flash",
}


def parse_env_file(path: Path) -> Dict[str, str]:
    """Parse KEY=VALUE lines. Supports comments, blank lines, optional quotes and 'export '."""
    values: Dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export "):]
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        else:
            # strip trailing inline comment for unquoted values
            if " #" in value:
                value = value.split(" #", 1)[0].rstrip()
        values[key] = value
    return values


def _float(value: Optional[str], default: float) -> float:
    try:
        return float(value) if value not in (None, "") else default
    except ValueError:
        return default


def _int(value: Optional[str], default: int) -> int:
    try:
        return int(value) if value not in (None, "") else default
    except ValueError:
        return default


@dataclass
class Settings:
    provider: str = "ollama"
    model: str = DEFAULT_MODELS["ollama"]
    api_key: str = ""
    ollama_url: str = "http://127.0.0.1:11434"
    openai_base_url: str = "https://api.openai.com/v1"
    temperature: float = 0.7
    max_tokens: int = 300
    seed: Optional[int] = None
    request_timeout: float = 90.0
    host: str = "127.0.0.1"
    port: int = 8000
    record: bool = True
    recordings_dir: Path = field(default_factory=lambda: ROOT / "recordings")

    @property
    def is_local_model(self) -> bool:
        return self.provider == "ollama"

    def public_dict(self) -> dict:
        """Settings that are safe to show in the UI (never the API key)."""
        return {
            "provider": self.provider,
            "model": self.model,
            "local_model": self.is_local_model,
            "temperature": self.temperature,
            "max_tokens": self.max_tokens,
            "seed": self.seed,
            "api_key_set": bool(self.api_key),
        }


def load_settings(env_path: Optional[Path] = None) -> Settings:
    file_values = parse_env_file(env_path or ROOT / ".env")

    def get(key: str, default: Optional[str] = None) -> Optional[str]:
        if key in os.environ and os.environ[key] != "":
            return os.environ[key]
        return file_values.get(key, default)

    provider = (get("PROVIDER", "ollama") or "ollama").strip().lower()
    if provider not in DEFAULT_MODELS:
        provider = "ollama"
    model = (get("MODEL") or "").strip() or DEFAULT_MODELS[provider]
    seed_raw = get("SEED")
    seed = _int(seed_raw, 0) if seed_raw not in (None, "") else None

    return Settings(
        provider=provider,
        model=model,
        api_key=(get("API_KEY", "") or "").strip(),
        ollama_url=(get("OLLAMA_URL", "http://127.0.0.1:11434") or "").rstrip("/"),
        openai_base_url=(get("OPENAI_BASE_URL", "https://api.openai.com/v1") or "").rstrip("/"),
        temperature=_float(get("TEMPERATURE"), 0.7),
        max_tokens=_int(get("MAX_TOKENS"), 300),
        seed=seed,
        request_timeout=_float(get("REQUEST_TIMEOUT"), 90.0),
        host=get("HOST", "127.0.0.1") or "127.0.0.1",
        port=_int(get("PORT"), 8000),
        record=(get("RECORD", "1") or "1").lower() not in ("0", "false", "no", "off"),
    )
