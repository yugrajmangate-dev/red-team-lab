"""Anthropic Messages API adapter (raw HTTPS + SSE, no SDK dependency)."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator, List, Optional

import httpx

from .base import ChatPiece, Message, Provider, ProviderError, Usage, iter_sse_data

API_URL = "https://api.anthropic.com/v1"
API_VERSION = "2023-06-01"


class AnthropicProvider(Provider):
    name = "anthropic"

    def _headers(self) -> dict:
        return {
            "x-api-key": self.settings.api_key,
            "anthropic-version": API_VERSION,
            "content-type": "application/json",
        }

    async def chat(
        self,
        messages: List[Message],
        system: str,
        *,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> AsyncIterator[ChatPiece]:
        self._require_key()
        body = {
            "model": self.model,
            "system": system,
            "messages": list(messages),
            "max_tokens": max_tokens or self.settings.max_tokens,
            "temperature": self.settings.temperature if temperature is None else temperature,
            "stream": True,
        }
        # Some models reject `temperature`; retry once without it.
        for attempt in range(2):
            usage = Usage()
            try:
                async with self._client() as client:
                    async with client.stream("POST", f"{API_URL}/messages", json=body,
                                             headers=self._headers()) as resp:
                        if resp.status_code != 200:
                            raw = (await resp.aread()).decode("utf-8", "replace")
                            if attempt == 0 and resp.status_code == 400 and "temperature" in raw:
                                body.pop("temperature", None)
                                continue
                            raise self._http_error(resp.status_code, raw)
                        async for event, data in iter_sse_data(resp):
                            try:
                                payload = json.loads(data)
                            except ValueError:
                                continue
                            kind = payload.get("type", event)
                            if kind == "message_start":
                                u = (payload.get("message") or {}).get("usage") or {}
                                usage.prompt_tokens = u.get("input_tokens")
                            elif kind == "content_block_delta":
                                delta = payload.get("delta") or {}
                                if delta.get("type") == "text_delta" and delta.get("text"):
                                    yield delta["text"]
                            elif kind == "message_delta":
                                u = payload.get("usage") or {}
                                if u.get("output_tokens") is not None:
                                    usage.completion_tokens = u.get("output_tokens")
                                stop = (payload.get("delta") or {}).get("stop_reason")
                                if stop:
                                    usage.extra["stop_reason"] = stop
                            elif kind == "error":
                                err = payload.get("error") or {}
                                raise ProviderError("provider_error",
                                                    f"anthropic: {err.get('message', 'stream error')}", "")
                        yield usage
                        return
            except ProviderError:
                raise
            except httpx.HTTPError as exc:
                raise self._network_error(exc)

    async def ping(self) -> dict:
        if not self.settings.api_key:
            return {"ok": False, "latency_ms": None, "code": "no_api_key",
                    "detail": "API_KEY is empty", "hint": "Add API_KEY=... to .env"}
        start = time.perf_counter()
        try:
            async with self._client(read_timeout=8.0) as client:
                resp = await client.get(f"{API_URL}/models", headers=self._headers())
        except httpx.HTTPError as exc:
            err = self._network_error(exc)
            return {"ok": False, "latency_ms": None, **err.to_dict(), "detail": err.message}
        latency = (time.perf_counter() - start) * 1000.0
        if resp.status_code != 200:
            err = self._http_error(resp.status_code, resp.text)
            return {"ok": False, "latency_ms": latency, **err.to_dict(), "detail": err.message}
        return {"ok": True, "latency_ms": latency, "detail": f"anthropic • {self.model}"}
