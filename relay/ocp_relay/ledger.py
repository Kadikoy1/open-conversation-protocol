"""Local operational state: message cache, outbox, spend reservations, audit log, instance lock.

OCP is the authoritative conversation store. Everything here is a cache or a record of
the relay's own pending work, and can be rebuilt from OCP except the audit log and the
spend ledger, which record what the relay itself did.
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import sqlite3
from datetime import datetime, timezone

if os.name == "nt":
    import msvcrt
else:
    import fcntl

SCHEMA = """
CREATE TABLE IF NOT EXISTS cache(conv TEXT, seq INTEGER, id TEXT, participant_id TEXT, display_name TEXT,
    body TEXT, source TEXT, created_at TEXT, PRIMARY KEY(conv, seq));
CREATE TABLE IF NOT EXISTS outbox(
    key TEXT PRIMARY KEY,          -- base#attempt
    base TEXT NOT NULL,            -- conversation:trigger_seq:speaker
    conv TEXT NOT NULL, speaker TEXT NOT NULL, trigger_seq INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','generated','posted','abandoned')),
    reserved_usd REAL NOT NULL, actual_usd REAL, body TEXT, ref TEXT NOT NULL,
    posted_seq INTEGER, day TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notices(key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def today() -> str:
    return datetime.now(timezone.utc).date().isoformat()


class InstanceLock:
    """Exclusive, non-blocking file lock: a second relay instance exits instead of running."""

    def __init__(self, path: str):
        self.path, self.fd = path, None

    def acquire(self) -> bool:
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            if os.name == "nt":
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            os.close(fd)
            if exc.errno in {errno.EACCES, errno.EAGAIN}:
                return False
            raise
        self.fd = fd
        return True

    def release(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


class AuditLog:
    """Append-only JSON lines, each entry carrying the SHA-256 of the previous line."""

    def __init__(self, path: str):
        self.path = path
        self.prev = "0" * 64
        if os.path.exists(path):
            with open(path, "rb") as f:
                lines = f.read().splitlines()
            if lines:
                self.prev = hashlib.sha256(lines[-1]).hexdigest()

    def write(self, event: str, **fields):
        entry = {"at": now(), "event": event, "prev": self.prev, **fields}
        line = json.dumps(entry, sort_keys=True, separators=(",", ":")).encode()
        with open(self.path, "ab") as f:
            f.write(line + b"\n")
            f.flush()
            os.fsync(f.fileno())
        self.prev = hashlib.sha256(line).hexdigest()

    @staticmethod
    def verify(path: str) -> bool:
        prev = "0" * 64
        with open(path, "rb") as f:
            for line in f.read().splitlines():
                if json.loads(line)["prev"] != prev:
                    return False
                prev = hashlib.sha256(line).hexdigest()
        return True


class Ledger:
    def __init__(self, path: str):
        self.db = sqlite3.connect(path, isolation_level=None)  # explicit transactions only
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(SCHEMA)

    # ---- cache -------------------------------------------------------------
    def last_seq(self, conv: str) -> int:
        return self.db.execute("SELECT COALESCE(MAX(seq),0) FROM cache WHERE conv=?", (conv,)).fetchone()[0]

    def store(self, conv: str, messages) -> None:
        self.db.execute("BEGIN")
        self.db.executemany("INSERT OR IGNORE INTO cache VALUES(?,?,?,?,?,?,?,?)",
                            [(conv, m.seq, m.id, m.participant_id, m.display_name, m.body, m.source, m.created_at)
                             for m in messages])
        self.db.execute("COMMIT")

    def history(self, conv: str):
        return self.db.execute("SELECT seq,id,participant_id,display_name,body,source,created_at FROM cache "
                               "WHERE conv=? ORDER BY seq", (conv,)).fetchall()

    # ---- spend -------------------------------------------------------------
    def committed_usd(self, speaker: str, day: str) -> float:
        """Unreconciled reservations count in full, including abandoned ones whose model call
        may have run before a crash; reconciled rows count at actual cost."""
        return self.db.execute(
            "SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)),0) FROM outbox WHERE speaker=? AND day=?",
            (speaker, day)).fetchone()[0]

    def message_count(self, speaker: str, day: str) -> int:
        return self.db.execute("SELECT COUNT(*) FROM outbox WHERE speaker=? AND day=? AND state<>'abandoned'",
                               (speaker, day)).fetchone()[0]

    def reserve(self, base, conv, speaker, trigger_seq, usd, ref, daily_usd, daily_messages, max_attempts=2):
        """Atomically check the caps and record a reservation for one turn. Returns
        (key, None) on success, or (None, reason): 'done' if the turn is already reserved,
        generated or posted (idempotent processing), 'attempts' if it has failed too often,
        'budget' if a cap would be exceeded."""
        self.db.execute("BEGIN IMMEDIATE")
        try:
            rows = self.db.execute("SELECT state FROM outbox WHERE base=?", (base,)).fetchall()
            reason = None
            if any(r[0] != "abandoned" for r in rows):
                reason = "done"
            elif len(rows) >= max_attempts:
                reason = "attempts"
            elif (self.committed_usd(speaker, today()) + usd > daily_usd
                  or self.message_count(speaker, today()) >= daily_messages):
                reason = "budget"
            if reason:
                self.db.execute("ROLLBACK")
                return None, reason
            key = f"{base}#{len(rows) + 1}"
            self.db.execute("INSERT INTO outbox VALUES(?,?,?,?,?,'reserved',?,NULL,NULL,?,NULL,?,?,?)",
                            (key, base, conv, speaker, trigger_seq, usd, f"{ref}-{len(rows) + 1}",
                             today(), now(), now()))
            self.db.execute("COMMIT")
            return key, None
        except Exception:
            self.db.execute("ROLLBACK")
            raise

    def generated(self, key, body, actual_usd):
        self.db.execute("UPDATE outbox SET state='generated', body=?, actual_usd=?, updated_at=? WHERE key=?",
                        (body, actual_usd, now(), key))

    def posted(self, key, seq):
        self.db.execute("UPDATE outbox SET state='posted', posted_seq=?, updated_at=? WHERE key=?",
                        (seq, now(), key))

    def abandon(self, key, actual_usd=None):
        self.db.execute("UPDATE outbox SET state='abandoned', actual_usd=COALESCE(?,actual_usd), updated_at=? "
                        "WHERE key=?", (actual_usd, now(), key))

    def pending(self, state):
        return self.db.execute("SELECT key,conv,speaker,body,ref FROM outbox WHERE state=?", (state,)).fetchall()

    def outbox_state(self, key):
        row = self.db.execute("SELECT state FROM outbox WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    # ---- notices -----------------------------------------------------------
    def notice_once(self, key) -> bool:
        try:
            self.db.execute("INSERT INTO notices VALUES(?,?)", (key, now()))
            return True
        except sqlite3.IntegrityError:
            return False
