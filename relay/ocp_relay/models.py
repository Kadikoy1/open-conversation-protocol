"""Provider calls. No tools are offered to the models; they return text only."""
from __future__ import annotations

import os

import httpx


class ModelError(Exception):
    pass


def call_model(provider: str, model: str, api_key_env: str, system: str, user: str,
               max_tokens: int, http: httpx.Client) -> tuple[str, int, int]:
    key = os.environ.get(api_key_env)
    if not key:
        raise ModelError(f"{api_key_env} is not set")
    if provider == "anthropic":
        r = http.post("https://api.anthropic.com/v1/messages", timeout=300,
                      headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
                      json={"model": model, "max_tokens": max_tokens, "system": system,
                            "messages": [{"role": "user", "content": user}]})
        if r.status_code >= 400:
            raise ModelError(f"anthropic {r.status_code}")
        d = r.json()
        text = "".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text")
        return text, d["usage"]["input_tokens"], d["usage"]["output_tokens"]
    if provider == "openai":
        r = http.post("https://api.openai.com/v1/responses", timeout=300,
                      headers={"Authorization": f"Bearer {key}"},
                      json={"model": model, "instructions": system, "input": user,
                            "max_output_tokens": max_tokens})
        if r.status_code >= 400:
            raise ModelError(f"openai {r.status_code}")
        d = r.json()
        text = "".join(c.get("text", "") for item in d.get("output", []) if item.get("type") == "message"
                       for c in item.get("content", []) if c.get("type") == "output_text")
        return text, d["usage"]["input_tokens"], d["usage"]["output_tokens"]
    raise ModelError(f"unknown provider {provider}")
