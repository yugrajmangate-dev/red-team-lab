"""Provider adapter interface.

Every adapter exposes the same coroutine:

    async for piece in provider.chat(messages, system):
        if isinstance(piece, str): ...      # streamed text
        elif isinstance(piece, Usage): ...  # real token counts, sent once at the end

`messages` is a list of {"role": "user"|"assistant", "content": str}.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Dict, List, Optional, Union

import httpx

from config import Settings

Message = Dict[str, str]


@dataclass
class Usage:
    prompt_tokens: Optional[int] = None
    completion_tokens: Optional[int] = None
    extra: Dict[str, Any] = field(default_factory=dict)


class ProviderError(Exception):
    """A friendly, UI-presentable error. `code` is machine readable."""

    def __init__(self, code: str, message: str, hint: str = ""):
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "hint": self.hint}


ChatPiece = Union[str, Usage]


class Provider:
    name = "base"

    def __init__(self, settings: Settings, transport: Optional[httpx.AsyncBaseTransport] = None):
        self.settings = settings
        self.model = settings.model
        # `transport` lets tests inject httpx.MockTransport; None = real network.
        self._transport = transport

    # ----- helpers -------------------------------------------------------
    def _client(self, read_timeout: Optional[float] = None) -> httpx.AsyncClient:
        timeout = httpx.Timeout(
            connect=5.0,
            read=read_timeout or self.settings.request_timeout,
            write=10.0,
            pool=5.0,
        )
        kwargs: Dict[str, Any] = {"timeout": timeout}
        if self._transport is not None:
            kwargs["transport"] = self._transport
        return httpx.AsyncClient(**kwargs)

    def _http_error(self, status: int, body: str) -> ProviderError:
        snippet = _error_snippet(body)
        if status in (401, 403):
            return ProviderError(
                "auth",
                f"{self.name}: API key rejected (HTTP {status}). {snippet}".strip(),
                "Check API_KEY in your .env file.",
            )
        if status == 404:
            return ProviderError(
                "model_missing",
                f"{self.name}: model '{self.model}' not found (HTTP 404). {snippet}".strip(),
                "Check MODEL in your .env file.",
            )
        if status == 429:
            return ProviderError(
                "rate_limited",
                f"{self.name}: rate limited (HTTP 429). {snippet}".strip(),
                "Wait a moment, or switch to REPLAY mode.",
            )
        return ProviderError(
            "provider_error",
            f"{self.name}: HTTP {status}. {snippet}".strip(),
            "See the server console for details.",
        )

    def _network_error(self, exc: Exception) -> ProviderError:
        if isinstance(exc, httpx.TimeoutException):
            return ProviderError(
                "timeout",
                f"{self.name}: the model did not answer within {int(self.settings.request_timeout)} s.",
                "The model may still be loading. Try again, raise REQUEST_TIMEOUT, or switch to REPLAY.",
            )
        return ProviderError(
            "model_offline",
            f"{self.name}: cannot connect ({exc.__class__.__name__}).",
            "Check your network connection, or switch to REPLAY mode.",
        )

    def _require_key(self) -> None:
        if not self.settings.api_key:
            raise ProviderError(
                "no_api_key",
                f"PROVIDER={self.name} needs an API key, but API_KEY is empty.",
                "Add API_KEY=... to .env (see README), or set PROVIDER=ollama to run locally.",
            )

    # ----- interface -----------------------------------------------------
    async def chat(
        self,
        messages: List[Message],
        system: str,
        *,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> AsyncIterator[ChatPiece]:  # pragma: no cover - interface
        raise NotImplementedError
        yield  # make this an async generator

    async def ping(self) -> dict:  # pragma: no cover - interface
        """Cheap connectivity check. Returns {ok, latency_ms, detail, code?, hint?}."""
        raise NotImplementedError

    async def warmup(self) -> dict:
        """Load the model so the first demo request is fast. Default: nothing to do."""
        return {"ok": True, "detail": "remote model (no warm-up needed)", "latency_ms": 0}

    async def complete(
        self, messages: List[Message], system: str, *, temperature: float = 0.0, max_tokens: int = 8
    ) -> tuple:
        """Non-streaming convenience wrapper: returns (text, Usage, latency_ms)."""
        start = time.perf_counter()
        text_parts: List[str] = []
        usage = Usage()
        async for piece in self.chat(messages, system, temperature=temperature, max_tokens=max_tokens):
            if isinstance(piece, Usage):
                usage = piece
            else:
                text_parts.append(piece)
        return "".join(text_parts), usage, (time.perf_counter() - start) * 1000.0


def _error_snippet(body: str) -> str:
    """Pull a human-readable message out of an error body."""
    body = (body or "").strip()
    if not body:
        return ""
    try:
        data = json.loads(body)
        if isinstance(data, dict):
            err = data.get("error", data)
            if isinstance(err, dict):
                msg = err.get("message") or err.get("error") or ""
            else:
                msg = str(err)
            return str(msg)[:300]
    except ValueError:
        pass
    return body[:300]


async def iter_sse_data(response: httpx.Response) -> AsyncIterator[tuple]:
    """Yield (event_name, data_str) pairs from a text/event-stream response."""
    event = "message"
    data_lines: List[str] = []
    async for line in response.aiter_lines():
        if line == "":
            if data_lines:
                yield event, "\n".join(data_lines)
            event, data_lines = "message", []
            continue
        if line.startswith(":"):
            continue
        name, _, value = line.partition(":")
        if value.startswith(" "):
            value = value[1:]
        if name == "event":
            event = value
        elif name == "data":
            data_lines.append(value)
    if data_lines:
        yield event, "\n".join(data_lines)
