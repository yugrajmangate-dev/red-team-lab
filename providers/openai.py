"""OpenAI Chat Completions adapter (also works with OpenAI-compatible servers via OPENAI_BASE_URL)."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator, List, Optional

import httpx

from .base import ChatPiece, Message, Provider, ProviderError, Usage, iter_sse_data


class OpenAIProvider(Provider):
    name = "openai"

    @property
    def base_url(self) -> str:
        return self.settings.openai_base_url.rstrip("/")

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.settings.api_key}", "Content-Type": "application/json"}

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
            "messages": [{"role": "system", "content": system}] + list(messages),
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_completion_tokens": max_tokens or self.settings.max_tokens,
            "temperature": self.settings.temperature if temperature is None else temperature,
        }
        if self.settings.seed is not None:
            body["seed"] = self.settings.seed
        # Reasoning models reject a custom temperature; retry once without it.
        for attempt in range(2):
            usage = Usage()
            try:
                async with self._client() as client:
                    async with client.stream("POST", f"{self.base_url}/chat/completions", json=body,
                                             headers=self._headers()) as resp:
                        if resp.status_code != 200:
                            raw = (await resp.aread()).decode("utf-8", "replace")
                            if attempt == 0 and resp.status_code == 400 and "temperature" in raw:
                                body.pop("temperature", None)
                                continue
                            raise self._http_error(resp.status_code, raw)
                        async for _event, data in iter_sse_data(resp):
                            if data.strip() == "[DONE]":
                                break
                            try:
                                payload = json.loads(data)
                            except ValueError:
                                continue
                            if payload.get("error"):
                                msg = (payload["error"] or {}).get("message", "stream error")
                                raise ProviderError("provider_error", f"openai: {msg}", "")
                            for choice in payload.get("choices") or []:
                                text = (choice.get("delta") or {}).get("content")
                                if text:
                                    yield text
                                if choice.get("finish_reason"):
                                    usage.extra["stop_reason"] = choice["finish_reason"]
                            u = payload.get("usage")
                            if u:
                                usage.prompt_tokens = u.get("prompt_tokens")
                                usage.completion_tokens = u.get("completion_tokens")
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
                resp = await client.get(f"{self.base_url}/models", headers=self._headers())
        except httpx.HTTPError as exc:
            err = self._network_error(exc)
            return {"ok": False, "latency_ms": None, **err.to_dict(), "detail": err.message}
        latency = (time.perf_counter() - start) * 1000.0
        if resp.status_code != 200:
            err = self._http_error(resp.status_code, resp.text)
            return {"ok": False, "latency_ms": latency, **err.to_dict(), "detail": err.message}
        return {"ok": True, "latency_ms": latency, "detail": f"openai • {self.model}"}
