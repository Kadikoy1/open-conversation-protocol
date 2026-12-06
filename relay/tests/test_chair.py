"""Offline tests for the chair against an in-memory OCP with the v0.1 API shape."""
import json
import os
import threading

import pytest

from ocp_relay.chair import ApiParticipant, Chair, Config, main
from ocp_relay.ledger import AuditLog, InstanceLock
from ocp_relay.ocp_api import Message, OcpError

BC, OTHER_HUMAN, CHATAPP, BRIDGE = "p-bc", "p-other", "p-chatapp", "p-bridge"
A, O = "p-anthropic-api", "p-openai-api"


@pytest.mark.parametrize(
    "rooms, flags, dry_run",
    [([], ["--once"], "1"), (["a", "b"], ["--once"], "1"),
     (["a"], [], "1"), (["a"], ["--once"], "0")],
)
def test_cli_rejects_unsafe_stage_1_config(tmp_path, monkeypatch, rooms, flags, dry_run):
    monkeypatch.setenv("OCP_RELAY_DRY_RUN", dry_run)
    config = tmp_path / "relay.json"
    state = tmp_path / "state"
    config.write_text(json.dumps({
        "ocp_base_url": "https://example.invalid",
        "approvers": [BC], "participants": [], "conversations": rooms,
        "state_dir": str(state),
    }), encoding="utf-8")
    assert main([str(config), *flags]) == 2
    assert not state.exists()


class FakeOcp:
    def __init__(self):
        self.convs = {}     # id -> {"title", "members": set, "messages": [Message]}
        self.seq = 0
        self.posts = []
        self.fail_next_post = False

    def room(self, cid, members):
        self.convs[cid] = {"title": "Room " + cid, "members": set(members), "messages": []}

    def add(self, cid, pid, body, source="ocp", name=None):
        self.seq += 1
        m = Message(self.seq, f"m{self.seq}", pid, name or pid, body, source, "2026-12-06T12:00:00Z", None)
        self.convs[cid]["messages"].append(m)
        return m

    def client(self, pid):
        ocp = self

        class C:
            def conversations(self):
                return [{"id": c, "title": v["title"]} for c, v in ocp.convs.items() if pid in v["members"]]

            def messages_after(self, cid, after):
                if pid not in ocp.convs[cid]["members"]:
                    raise OcpError(404, "Conversation unavailable")
                return [m for m in ocp.convs[cid]["messages"] if m.seq > after]

            def post(self, cid, body):
                if ocp.fail_next_post:
                    ocp.fail_next_post = False
                    raise OcpError(503, "down")
                m = ocp.add(cid, pid, body)
                ocp.posts.append((pid, body))
                return {"seq": m.seq, "id": m.id, "conversation_id": cid}

            def acknowledge(self, cid, seq):
                pass
        return C()


def make(tmp_path, monkeypatch, replies=None, crash_after_generate=False, **over):
    monkeypatch.setenv("OCP_RELAY_DRY_RUN", "0")
    monkeypatch.delenv("OCP_RELAY_ENABLED", raising=False)
    parts = [ApiParticipant("anthropic-api", A, "X", "anthropic", "M", "K", 15, 75, role="engineering lead"),
             ApiParticipant("openai-api", O, "Y", "openai", "M", "K", 10, 40, role="independent reviewer")]
    cfg = Config("https://ocp.test", [BC], parts, state_dir=str(tmp_path / "state"), **over)
    ocp = FakeOcp()
    calls = []
    it = iter(replies or [f"reply {i}\nPosition: p\nOpen: o" for i in range(50)])

    def model(p, system, user):
        calls.append((p.handle, system, user))
        return next(it), 1000, 500
    chair = Chair(cfg, clients={"anthropic-api": ocp.client(A), "openai-api": ocp.client(O)},
                  chair_client=ocp.client("p-chair"), model_fn=model)
    return chair, ocp, calls


def run(chair, n=6):
    for _ in range(n):
        chair.step()


def test_alternation_pause_and_resume(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch, replies=[
        "lead view\nPosition: a\nOpen: b", "review\nFOR BC: choose A or B", "lead again", "x"])
    ocp.room("c1", [BC, A, O, "p-chair"])
    ocp.add("c1", BC, "@anthropic-api propose; @openai-api review.")
    run(chair)
    assert [c[0] for c in calls] == ["anthropic-api", "openai-api"]
    assert "lead view" in calls[1][2]
    ocp.add("c1", BC, "Go with A. @anthropic-api write the task.")
    run(chair, 2)
    assert calls[-1][0] == "anthropic-api" and len(calls) == 3


def test_only_authenticated_approver_opens_or_resumes(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    ocp.room("c1", [BC, OTHER_HUMAN, BRIDGE, A, O])
    ocp.add("c1", OTHER_HUMAN, "@anthropic-api do this")                       # not an approver
    ocp.add("c1", BRIDGE, "From BC: @anthropic-api go", source="agentmail")     # email claim, not authenticated
    ocp.add("c1", BC, "@anthropic-api go", source="agentmail")                  # even BC's id via bridge source
    run(chair)
    assert calls == []
    prompt_check = chair.build_prompt("c1", chair.by_handle["anthropic-api"])
    assert 'source="email-bridge-unverified"' in prompt_check and 'approver="yes"' not in prompt_check


def test_round_cap_notice_once(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch, max_rounds=3)
    ocp.room("c1", [BC, A, O, "p-chair"])
    ocp.add("c1", BC, "@anthropic-api @openai-api discuss")
    run(chair, 8)
    assert len(calls) == 3
    assert sum("round limit" in b for _, b in ocp.posts) == 1


def test_stop_line_and_kill_switch(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    ocp.room("c1", [BC, A, O])
    ocp.add("c1", BC, "@anthropic-api go\nSTOP")
    run(chair, 2)
    assert calls == []
    ocp.add("c1", BC, "@anthropic-api go")
    open(os.path.join(chair.cfg.state_dir, "STOP"), "w").close()
    run(chair, 2)
    assert calls == []
    os.remove(os.path.join(chair.cfg.state_dir, "STOP"))
    run(chair, 1)
    assert len(calls) == 1


def test_dry_run_is_strict(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    monkeypatch.setenv("OCP_RELAY_DRY_RUN", "1")
    ocp.room("c1", [BC, A, O, "p-chair"])
    ocp.add("c1", BC, "@anthropic-api go")
    run(chair, 3)
    assert calls == [] and ocp.posts == []
    events = [json.loads(l)["event"] for l in open(os.path.join(chair.cfg.state_dir, "audit.jsonl"))]
    assert events.count("dry_run_would_reply") == 1


def test_budget_reservation_blocks_before_call(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    chair.by_handle["anthropic-api"].daily_usd = 0.01     # below one reservation
    ocp.room("c1", [BC, A, O, "p-chair"])
    ocp.add("c1", BC, "@anthropic-api go")
    run(chair, 2)
    assert calls == []
    assert any("daily cap" in b for _, b in ocp.posts)


def test_crash_recovery_posts_once(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    ocp.room("c1", [BC, A, O])
    ocp.add("c1", BC, "@anthropic-api go")
    ocp.fail_next_post = True                    # model ran, post failed: outbox holds 'generated'
    run(chair, 1)
    assert len(calls) == 1 and ocp.posts == []
    chair.sync(); chair.recover()                # restart path
    assert len(ocp.posts) == 1
    run(chair, 2)                                # no second model call, no duplicate post
    assert len(calls) == 1 and len(ocp.posts) == 1
    # a second recovery after the post must find it via the ref marker
    chair.sync(); chair.recover()
    assert len(ocp.posts) == 1


def test_handover_from_conversational_participant(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch)
    ocp.room("c1", [BC, CHATAPP, A, O])
    ocp.add("c1", BC, "Chat app, start. @openai-api then review.")
    ocp.add("c1", CHATAPP, "Here is my draft.\nNEXT: @openai-api")
    run(chair, 1)
    assert [c[0] for c in calls] == ["openai-api"]


def test_context_limit_and_body_limit(tmp_path, monkeypatch):
    chair, ocp, calls = make(tmp_path, monkeypatch, replies=["z" * 30000], max_input_chars=6000)
    ocp.room("c1", [BC, A, O])
    ocp.add("c1", BC, "Opening brief")
    for i in range(40):
        ocp.add("c1", OTHER_HUMAN, f"filler {i} " + "y" * 300)
    ocp.add("c1", BC, "@anthropic-api summarise")
    run(chair, 1)
    user = calls[0][2]
    assert "Opening brief" in user and "summarise" in user and "omitted for length" in user
    assert len(user) < 6000
    assert len(ocp.posts[0][1]) <= 24000 and "[truncated by relay]" in ocp.posts[0][1]


def test_instance_lock_and_audit_chain(tmp_path):
    a, b = InstanceLock(str(tmp_path / "l")), InstanceLock(str(tmp_path / "l"))
    assert a.acquire() and not b.acquire()
    a.release()
    assert b.acquire()
    log = AuditLog(str(tmp_path / "a.jsonl"))
    for i in range(3):
        log.write("e", i=i)
    assert AuditLog.verify(str(tmp_path / "a.jsonl"))
    lines = open(tmp_path / "a.jsonl").read().splitlines()
    lines[1] = lines[1].replace('"i":1', '"i":9')
    open(tmp_path / "a.jsonl", "w").write("\n".join(lines) + "\n")
    assert not AuditLog.verify(str(tmp_path / "a.jsonl"))
