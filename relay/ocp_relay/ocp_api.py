"""Minimal client for the OCP v0.1 REST API (conversations, messages, cursors)."""
from __future__ import annotations

import time
from dataclasses import dataclass

import httpx


class OcpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"OCP {status}: {message}")
        self.status = status


@dataclass(frozen=True)
class Message:
    seq: int
    id: str
    participant_id: str
    display_name: str
    body: str
    source: str            # "ocp" for authenticated posts, "agentmail" for bridge imports
    created_at: str
    email_claims: dict | None


class OcpClient:
    """One client per OCP participant credential."""

    def __init__(self, base_url: str, token: str, http: httpx.Client | None = None, timeout: float = 20):
        self.base = base_url.rstrip("/")
        self.headers = {"Authorization": f"Bearer {token}"}
        self.http = http or httpx.Client(timeout=timeout)

    def _req(self, method: str, path: str, **kw):
        for attempt in range(3):
            r = self.http.request(method, self.base + path, headers=self.headers, **kw)
            if r.status_code == 429 and attempt < 2:
                time.sleep(min(int(r.headers.get("Retry-After", "5")), 60))
                continue
            if r.status_code >= 400:
                try:
                    msg = r.json().get("error", r.text)
                except ValueError:
                    msg = r.text
                raise OcpError(r.status_code, msg[:200])
            return r.json() if r.content else None
        raise OcpError(429, "rate limited")

    def conversations(self) -> list[dict]:
        out, after = [], None
        while True:
            page = self._req("GET", "/api/conversations", params={"after": after} if after else None)
            out += page["conversations"]
            after = page.get("next")
            if not after:
                return out

    def messages_after(self, conversation_id: str, after: int) -> list[Message]:
        out = []
        while True:
            page = self._req("GET", f"/api/conversations/{conversation_id}/messages", params={"after": after})
            for m in page["messages"]:
                out.append(Message(m["seq"], m["id"], m["participant_id"], m.get("display_name") or "",
                                   m["body"], m.get("source", "ocp"), m.get("created_at", ""),
                                   m.get("email_sender_claims")))
            after = page["next"]
            if not page.get("more"):
                return out

    def post(self, conversation_id: str, body: str) -> dict:
        return self._req("POST", f"/api/conversations/{conversation_id}/messages", json={"body": body})

    def acknowledge(self, conversation_id: str, seq: int) -> None:
        self._req("POST", f"/api/conversations/{conversation_id}/cursor", json={"last_seq": seq})
