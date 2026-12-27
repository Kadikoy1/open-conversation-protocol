"""Email fallback for the OCP relay: two API models in a moderated AgentMail conversation.

Use only when OCP is unavailable. OCP remains the authoritative store; this path keeps
its own SQLite transcript. Sender authenticity rests on AgentMail's authentication
labels, which is weaker than an authenticated OCP participant.

The chair is plain code. It reads the two model inboxes, keeps the shared
transcript in SQLite, decides whose turn it is, calls that model's API and
sends the reply by email. Bourn starts every conversation and is copied on
every message. Guards: kill switch, rounds per conversation, daily message
cap, daily spend cap, and a hard pause on any "FOR BC" line.

Starting a conversation: email one model inbox with "[OCP]" in the subject,
copy the other model inbox, and address the first speaker in To.
"""
from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parseaddr

import httpx

TAG = "[OCP]"
FOR_BC = re.compile(r"^\s*FOR BC\b", re.IGNORECASE | re.MULTILINE)


@dataclass
class Participant:
    name: str            # display name used in the transcript
    inbox: str           # AgentMail inbox id (its address)
    provider: str        # "anthropic" or "openai"
    model: str
    price_in: float      # USD per million input tokens
    price_out: float     # USD per million output tokens


@dataclass
class Config:
    participants: list[Participant]
    bc_addresses: set[str]
    max_rounds: int = 6           # model messages allowed after each BC message
    daily_messages: int = 40      # per model
    daily_spend_usd: float = 5.0  # per model
    max_tokens: int = 2000
    poll_seconds: int = 60
    lookback_days: int = 3
    stop_file: str = "STOP"
    db_path: str = "ocp.db"

    @staticmethod
    def from_env() -> "Config":
        e = os.environ
        parts = [
            Participant("Anthropic model (API)", e["OCP_ANTHROPIC_INBOX"], "anthropic", e["ANTHROPIC_MODEL"],
                        float(e.get("OCP_ANTHROPIC_PRICE_IN", "15")), float(e.get("OCP_ANTHROPIC_PRICE_OUT", "75"))),
            Participant("OpenAI model (API)", e["OCP_OPENAI_INBOX"], "openai", e["OPENAI_MODEL"],
                        float(e.get("OCP_OPENAI_PRICE_IN", "10")), float(e.get("OCP_OPENAI_PRICE_OUT", "40"))),
        ]
        return Config(
            participants=parts,
            bc_addresses={a.strip().lower() for a in e["OCP_BC_ADDRESSES"].split(",")},
            max_rounds=int(e.get("OCP_MAX_ROUNDS", "6")),
            daily_messages=int(e.get("OCP_DAILY_MESSAGES", "40")),
            daily_spend_usd=float(e.get("OCP_DAILY_SPEND_USD", "5")),
            max_tokens=int(e.get("OCP_MAX_TOKENS", "2000")),
            poll_seconds=int(e.get("OCP_POLL_SECONDS", "60")),
            stop_file=e.get("OCP_STOP_FILE", "STOP"),
            db_path=e.get("OCP_DB", "ocp.db"),
        )


SYSTEM = """You are {me}, one of two AI models working for the configured human approver (BC) in an email conversation moderated by a relay. The other model is {other}. BC reads every message and decides.

Rules:
- Stay on the topic in the subject line. One topic per conversation.
- Be concise and specific. Disagree where you disagree, with reasons; do not agree for the sake of it.
- You have no tools and no files. You know only what is in this transcript. Do not claim to have checked, built or sent anything outside it.
- End every message with two lines: "Position: <what you hold>" and "Open: <what you want from the other model>".
- When a point needs BC's decision, or you and {other} have reached an agreed outcome, add a line starting "FOR BC:" setting out the decision and the options. The conversation then pauses until BC replies.
"""


# ---------------------------------------------------------------- storage

def open_db(path: str) -> sqlite3.Connection:
    db = sqlite3.connect(path)
    db.executescript("""
    CREATE TABLE IF NOT EXISTS entries(
        conv TEXT, author TEXT, to_addrs TEXT, text TEXT, ts TEXT,
        message_id TEXT, inbox TEXT, digest TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS answered(message_digest TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS usage(day TEXT, participant TEXT, messages INT, usd REAL,
        PRIMARY KEY(day, participant));
    CREATE TABLE IF NOT EXISTS notices(conv TEXT, kind TEXT, after_digest TEXT,
        PRIMARY KEY(conv, kind, after_digest));
    """)
    return db


def conv_key(subject: str) -> str:
    s = subject or ""
    while True:
        new = re.sub(r"^\s*(re|fwd?|aw)\s*:\s*", "", s, flags=re.IGNORECASE)
        if new == s:
            break
        s = new
    return s.strip().lower()


def addr(value) -> str:
    return parseaddr(value or "")[1].lower()


# ---------------------------------------------------------------- models

def call_model(p: Participant, system: str, user: str, max_tokens: int,
               client: httpx.Client) -> tuple[str, int, int]:
    if p.provider == "anthropic":
        r = client.post("https://api.anthropic.com/v1/messages", timeout=180, headers={
            "x-api-key": os.environ["ANTHROPIC_API_KEY"], "anthropic-version": "2023-06-01"},
            json={"model": p.model, "max_tokens": max_tokens, "system": system,
                  "messages": [{"role": "user", "content": user}]})
        r.raise_for_status()
        d = r.json()
        text = "".join(b.get("text", "") for b in d["content"] if b.get("type") == "text")
        return text, d["usage"]["input_tokens"], d["usage"]["output_tokens"]
    if p.provider == "openai":
        r = client.post("https://api.openai.com/v1/responses", timeout=180, headers={
            "Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}"},
            json={"model": p.model, "instructions": system, "input": user,
                  "max_output_tokens": max_tokens})
        r.raise_for_status()
        d = r.json()
        text = "".join(c.get("text", "") for item in d.get("output", []) if item.get("type") == "message"
                       for c in item.get("content", []) if c.get("type") == "output_text")
        return text, d["usage"]["input_tokens"], d["usage"]["output_tokens"]
    raise ValueError(p.provider)


# ---------------------------------------------------------------- chair

class Chair:
    def __init__(self, cfg: Config, mail, model_fn=None):
        self.cfg, self.mail = cfg, mail
        self.db = open_db(cfg.db_path)
        self.by_inbox = {p.inbox.lower(): p for p in cfg.participants}
        self.http = httpx.Client()
        self.anchors: dict[tuple[str, str], str] = {}
        self.model_fn = model_fn or (lambda p, s, u: call_model(p, s, u, cfg.max_tokens, self.http))

    def log(self, msg: str):
        print(f"{datetime.now(timezone.utc):%Y-%m-%d %H:%M:%S} {msg}", flush=True)

    def author_of(self, from_addr: str) -> str | None:
        if from_addr in self.by_inbox:
            return self.by_inbox[from_addr].name
        if from_addr in self.cfg.bc_addresses:
            return "BC"
        return None  # anyone else is ignored

    # 1. read both inboxes into the shared transcript
    def ingest(self):
        after = datetime.now(timezone.utc) - timedelta(days=self.cfg.lookback_days)
        for p in self.cfg.participants:
            threads = self.mail.inboxes.threads.list(p.inbox, after=after, limit=50).threads or []
            for t in threads:
                if TAG.lower() not in (t.subject or "").lower():
                    continue
                full = self.mail.inboxes.threads.get(p.inbox, t.thread_id)
                for m in full.messages or []:
                    self.anchors[(conv_key(m.subject), p.inbox.lower())] = m.message_id
                    author = self.author_of(addr(m.from_))
                    if author is None:
                        continue
                    if author == "BC" and any(l.lower() == "unauthenticated" for l in (m.labels or [])):
                        continue  # an approver message must pass the provider's sender authentication
                    if author != "BC" and addr(m.from_) != p.inbox.lower():
                        continue  # take each model's messages from its own sent copy only
                    text = (m.extracted_text or m.text or "").strip()
                    digest = hashlib.sha256(f"{conv_key(m.subject)}|{author}|{text}".encode()).hexdigest()
                    to = ",".join(addr(x) for x in (m.to or []))
                    self.db.execute("INSERT OR IGNORE INTO entries VALUES(?,?,?,?,?,?,?,?)",
                                    (conv_key(m.subject), author, to, text, m.timestamp.isoformat(),
                                     m.message_id, p.inbox, digest))
        self.db.commit()

    def transcript(self, conv):
        return self.db.execute("SELECT author,to_addrs,text,ts,message_id,inbox,digest FROM entries "
                               "WHERE conv=? ORDER BY ts", (conv,)).fetchall()

    # 2. decide turns and respond
    def step(self):
        if os.path.exists(self.cfg.stop_file) or os.environ.get("OCP_ENABLED", "1") == "0":
            self.log("kill switch on; nothing sent")
            return
        self.ingest()
        convs = [r[0] for r in self.db.execute("SELECT DISTINCT conv FROM entries")]
        for conv in convs:
            self.handle(conv)

    def handle(self, conv):
        rows = self.transcript(conv)
        if not rows:
            return
        last = rows[-1]
        author, to_addrs, _, _, message_id, inbox, digest = last
        if self.db.execute("SELECT 1 FROM answered WHERE message_digest=?", (digest,)).fetchone():
            return
        if not any(r[0] == "BC" for r in rows):
            return  # only BC can open a conversation
        since_bc = rows[max(i for i, r in enumerate(rows) if r[0] == "BC"):]
        model_turns = [r for r in since_bc if r[0] != "BC"]
        if any(FOR_BC.search(r[2]) for r in model_turns):
            return  # paused until BC replies
        if len(model_turns) >= self.cfg.max_rounds:
            self.notice(conv, "round-cap", digest, f"Round limit ({self.cfg.max_rounds}) reached. Reply in the thread to continue.")
            return

        if author == "BC":
            targets = [self.by_inbox[a] for a in to_addrs.split(",") if a in self.by_inbox]
            if not targets:
                return
            speaker = targets[0]
        else:
            speaker = next(p for p in self.cfg.participants if p.name != author)
        other = next(p for p in self.cfg.participants if p is not speaker)

        # reply from the speaker's own inbox, to a message that sits in that inbox
        anchor = self.anchors.get((conv, speaker.inbox.lower()))
        if anchor is None:
            self.notice(conv, "not-copied", digest, f"{speaker.name}'s inbox is not on this thread. Copy both model inboxes when starting.")
            return

        if not self.within_budget(speaker):
            self.notice(conv, f"budget-{speaker.name}", digest, f"{speaker.name} has reached its daily message or spend cap.")
            return

        if os.environ.get("OCP_DRY_RUN", "1") != "0":   # dry run unless explicitly disabled
            self.log(f"dry run: {speaker.name} would reply in '{conv}' to {other.name}")
            return

        system = SYSTEM.format(me=speaker.name, other=other.name)
        lines = [f"Conversation: {conv}", ""]
        for a, _, text, ts, *_ in rows:
            lines.append(f"--- {a} ({ts[:16]}) ---\n{text}\n")
        lines.append(f"Write {speaker.name}'s next message.")
        text, tin, tout = self.model_fn(speaker, system, "\n".join(lines))
        usd = tin / 1e6 * speaker.price_in + tout / 1e6 * speaker.price_out

        self.mail.inboxes.messages.reply(speaker.inbox, anchor, to=[other.inbox],
                                         cc=sorted(self.cfg.bc_addresses), text=text.strip(),
                                         idempotency_key=f"ocp-{digest[:32]}")
        self.db.execute("INSERT INTO answered VALUES(?)", (digest,))
        day = datetime.now(timezone.utc).date().isoformat()
        self.db.execute("INSERT INTO usage VALUES(?,?,1,?) ON CONFLICT(day,participant) DO UPDATE "
                        "SET messages=messages+1, usd=usd+excluded.usd", (day, speaker.name, usd))
        self.db.commit()
        self.log(f"{speaker.name} replied in '{conv}' (${usd:.3f}){' [FOR BC]' if FOR_BC.search(text) else ''}")

    def within_budget(self, p):
        day = datetime.now(timezone.utc).date().isoformat()
        row = self.db.execute("SELECT messages, usd FROM usage WHERE day=? AND participant=?",
                              (day, p.name)).fetchone() or (0, 0.0)
        return row[0] < self.cfg.daily_messages and row[1] < self.cfg.daily_spend_usd

    def notice(self, conv, kind, after_digest, body):
        if self.db.execute("SELECT 1 FROM notices WHERE conv=? AND kind=? AND after_digest=?",
                           (conv, kind, after_digest)).fetchone():
            return
        sender = self.cfg.participants[0].inbox
        self.mail.inboxes.messages.send(sender, to=sorted(self.cfg.bc_addresses),
                                        subject=f"OCP relay notice: {conv}", text=body)
        self.db.execute("INSERT INTO notices VALUES(?,?,?)", (conv, kind, after_digest))
        self.db.commit()
        self.log(f"notice '{kind}' for '{conv}'")


def main():
    from agentmail import AgentMail
    cfg = Config.from_env()
    chair = Chair(cfg, AgentMail(api_key=os.environ["AGENTMAIL_API_KEY"]))
    once = "--once" in sys.argv
    while True:
        try:
            chair.step()
        except Exception as exc:  # keep running; errors are logged, nothing is retried blindly
            chair.log(f"error: {exc!r}")
        if once:
            break
        time.sleep(cfg.poll_seconds)


if __name__ == "__main__":
    main()
