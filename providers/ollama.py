"""Ollama adapter (local, default). Uses the native /api/chat NDJSON stream."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator, List, Optional

import httpx

from .base import ChatPiece, Message, Provider, ProviderError, Usage


class OllamaProvider(Provider):
    name = "ollama"

    @property
    def base_url(self) -> str:
        return self.settings.ollama_url

    def _offline(self) -> ProviderError:
        return ProviderError(
            "model_offline",
            f"Can't reach Ollama at {self.base_url}.",
            "Start Ollama (open the Ollama app, or run `ollama serve`), or switch to REPLAY mode.",
        )

    def _missing(self) -> ProviderError:
        return ProviderError(
            "model_missing",
            f"Ollama is running, but the model '{self.model}' isn't downloaded yet.",
            f"Run:  ollama pull {self.model}",
        )

    async def chat(
        self,
        messages: List[Message],
        system: str,
        *,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> AsyncIterator[ChatPiece]:
        options = {
            "temperature": self.settings.temperature if temperature is None else temperature,
            "num_predict": max_tokens or self.settings.max_tokens,
            "num_ctx": 4096,
        }
        if self.settings.seed is not None:
            options["seed"] = self.settings.seed
        body = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}] + list(messages),
            "stream": True,
            "options": options,
            "keep_alive": "30m",
        }
        try:
            async with self._client() as client:
                async with client.stream("POST", f"{self.base_url}/api/chat", json=body) as resp:
                    if resp.status_code == 404:
                        await resp.aread()
                        raise self._missing()
                    if resp.status_code != 200:
                        raw = (await resp.aread()).decode("utf-8", "replace")
                        raise self._http_error(resp.status_code, raw)
                    async for line in resp.aiter_lines():
                        if not line.strip():
                            continue
                        try:
                            data = json.loads(line)
                        except ValueError:
                            continue
                        if data.get("error"):
                            raise ProviderError("model_error", f"Ollama: {data['error']}", "")
                        content = (data.get("message") or {}).get("content") or ""
                        if content:
                            yield content
                        if data.get("done"):
                            yield Usage(
                                prompt_tokens=data.get("prompt_eval_count"),
                                completion_tokens=data.get("eval_count"),
                                extra={
                                    "load_ms": _ns_to_ms(data.get("load_duration")),
                                    "prompt_eval_ms": _ns_to_ms(data.get("prompt_eval_duration")),
                                    "eval_ms": _ns_to_ms(data.get("eval_duration")),
                                    "total_ms": _ns_to_ms(data.get("total_duration")),
                                    "done_reason": data.get("done_reason"),
                                },
                            )
        except ProviderError:
            raise
        except (httpx.ConnectError, httpx.ConnectTimeout):
            raise self._offline()
        except httpx.HTTPError as exc:
            raise self._network_error(exc)

    async def ping(self) -> dict:
        start = time.perf_counter()
        try:
            async with self._client(read_timeout=5.0) as client:
                resp = await client.get(f"{self.base_url}/api/tags")
        except httpx.HTTPError:
            err = self._offline()
            return {"ok": False, "latency_ms": None, **err.to_dict(), "detail": err.message}
        latency = (time.perf_counter() - start) * 1000.0
        if resp.status_code != 200:
            return {"ok": False, "latency_ms": latency, "code": "provider_error",
                    "detail": f"Ollama answered HTTP {resp.status_code}", "hint": ""}
        names = [m.get("name", "") for m in resp.json().get("models", [])]
        wanted = self.model if ":" in self.model else f"{self.model}:latest"
        if wanted not in names and self.model not in names:
            err = self._missing()
            return {"ok": False, "latency_ms": latency, **err.to_dict(), "detail": err.message,
                    "available": names}
        return {"ok": True, "latency_ms": latency, "detail": f"ollama • {self.model}", "available": names}

    async def warmup(self) -> dict:
        """An empty-prompt generate call makes Ollama load the model into memory."""
        start = time.perf_counter()
        try:
            async with self._client(read_timeout=120.0) as client:
                resp = await client.post(
                    f"{self.base_url}/api/generate",
                    json={"model": self.model, "prompt": "", "keep_alive": "30m"},
                )
        except httpx.HTTPError:
            err = self._offline()
            return {"ok": False, **err.to_dict(), "detail": err.message, "latency_ms": None}
        latency = (time.perf_counter() - start) * 1000.0
        if resp.status_code == 404:
            err = self._missing()
            return {"ok": False, **err.to_dict(), "detail": err.message, "latency_ms": latency}
        if resp.status_code != 200:
            return {"ok": False, "code": "provider_error", "detail": f"HTTP {resp.status_code}",
                    "hint": "", "latency_ms": latency}
        data = resp.json()
        return {
            "ok": True,
            "latency_ms": latency,
            "load_ms": _ns_to_ms(data.get("load_duration")),
            "detail": "model loaded in memory",
        }


def _ns_to_ms(value) -> Optional[float]:
    if value is None:
        return None
    try:
        return round(float(value) / 1e6, 1)
    except (TypeError, ValueError):
        return None
