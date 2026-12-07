"""Google Gemini adapter (Generative Language API, streamGenerateContent over SSE)."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator, List, Optional

import httpx

from .base import ChatPiece, Message, Provider, ProviderError, Usage, iter_sse_data

API_URL = "https://generativelanguage.googleapis.com/v1beta"


class GeminiProvider(Provider):
    name = "gemini"

    def _headers(self) -> dict:
        return {"x-goog-api-key": self.settings.api_key, "Content-Type": "application/json"}

    async def chat(
        self,
        messages: List[Message],
        system: str,
        *,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> AsyncIterator[ChatPiece]:
        self._require_key()
        contents = [
            {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
            for m in messages
        ]
        gen_cfg = {
            "temperature": self.settings.temperature if temperature is None else temperature,
            "maxOutputTokens": max_tokens or self.settings.max_tokens,
        }
        if "flash" in self.model:
            # Thinking tokens would otherwise eat the small output budget.
            gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}
        body = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": contents,
            "generationConfig": gen_cfg,
        }
        url = f"{API_URL}/models/{self.model}:streamGenerateContent?alt=sse"
        for attempt in range(2):
            usage = Usage()
            try:
                async with self._client() as client:
                    async with client.stream("POST", url, json=body, headers=self._headers()) as resp:
                        if resp.status_code != 200:
                            raw = (await resp.aread()).decode("utf-8", "replace")
                            if attempt == 0 and resp.status_code == 400 and "thinking" in raw.lower():
                                gen_cfg.pop("thinkingConfig", None)
                                continue
                            raise self._http_error(resp.status_code, raw)
                        async for _event, data in iter_sse_data(resp):
                            try:
                                payload = json.loads(data)
                            except ValueError:
                                continue
                            if payload.get("error"):
                                msg = (payload["error"] or {}).get("message", "stream error")
                                raise ProviderError("provider_error", f"gemini: {msg}", "")
                            for cand in payload.get("candidates") or []:
                                for part in (cand.get("content") or {}).get("parts") or []:
                                    if part.get("text") and not part.get("thought"):
                                        yield part["text"]
                                if cand.get("finishReason"):
                                    usage.extra["stop_reason"] = cand["finishReason"]
                            meta = payload.get("usageMetadata")
                            if meta:
                                usage.prompt_tokens = meta.get("promptTokenCount")
                                usage.completion_tokens = meta.get("candidatesTokenCount")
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
        return {"ok": True, "latency_ms": latency, "detail": f"gemini • {self.model}"}
