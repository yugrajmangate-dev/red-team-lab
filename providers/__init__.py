"""Pluggable LLM providers. Pick one with PROVIDER= in .env."""
from __future__ import annotations

from typing import Optional

import httpx

from config import Settings

from .anthropic import AnthropicProvider
from .base import Provider, ProviderError, Usage
from .gemini import GeminiProvider
from .ollama import OllamaProvider
from .openai import OpenAIProvider

PROVIDERS = {
    "ollama": OllamaProvider,
    "anthropic": AnthropicProvider,
    "openai": OpenAIProvider,
    "gemini": GeminiProvider,
}


def get_provider(settings: Settings, transport: Optional[httpx.AsyncBaseTransport] = None) -> Provider:
    cls = PROVIDERS.get(settings.provider, OllamaProvider)
    return cls(settings, transport=transport)


__all__ = ["get_provider", "Provider", "ProviderError", "Usage", "PROVIDERS"]
