"""Integration test against a local OCP Worker (no external services, no model calls).

Start the Worker first:  node test/start-worker.mjs   (serves http://127.0.0.1:8797)
Then:                    OCP_LOCAL=1 python -m pytest relay/tests/test_live_local.py
"""
import json
import os

import httpx
import pytest

from ocp_relay.chair import ApiParticipant, Chair, Config, main
from ocp_relay.ledger import AuditLog
from ocp_relay.ocp_api import OcpClient, OcpError

BASE = "http://127.0.0.1:8797"
ADMIN = {"Authorization": "Bearer " + "e" * 64}
pytestmark = pytest.mark.skipif(os.environ.get("OCP_LOCAL") != "1", reason="local Worker not requested")


def enrol(http, name, kind):
    pid = http.post(BASE + "/api/admin/participants", headers=ADMIN, json={"display_name": name, "kind": kind}).json()["id"]
    tok = http.post(BASE + f"/api/admin/participants/{pid}/credentials", headers=ADMIN, json={"hours": 1}).json()["token"]
    return pid, OcpClient(BASE, tok, http)


def test_relay_against_local_ocp(tmp_path, monkeypatch):
    monkeypatch.setenv("OCP_RELAY_DRY_RUN", "0")
    http = httpx.Client(timeout=10)
    bc_id, bc = enrol(http, "BC", "human")
    a_id, a = enrol(http, "Anthropic model (API relay)", "llm")
    o_id, o = enrol(http, "OpenAI model (API relay)", "llm")
    ch_id, ch = enrol(http, "OCP relay chair", "app")
    x_id, x = enrol(http, "Not a member", "human")

    conv = http.post(BASE + "/api/conversations", headers=bc.headers, json={"title": "Relay integration"}).json()["id"]
    for pid in (a_id, o_id, ch_id):
        r = http.put(BASE + f"/api/conversations/{conv}/members/{pid}", headers=bc.headers, json={"role": "writer"})
        assert r.status_code == 204
    bc.post(conv, "@anthropic-api propose a plan. @openai-api review it.")

    replies = iter(["Plan: do X.\nPosition: X\nOpen: review", "Review: X lacks tests.\nFOR BC: approve X with tests?"])
    calls = []

    def model(p, system, user):
        calls.append(p.handle)
        return next(replies), 800, 200

    parts = [ApiParticipant("anthropic-api", a_id, "-", "anthropic", "-", "-", 15, 75, role="engineering lead"),
             ApiParticipant("openai-api", o_id, "-", "openai", "-", "-", 10, 40, role="independent reviewer")]
    cfg = Config(BASE, [bc_id], parts, state_dir=str(tmp_path / "s"), max_rounds=4)
    chair = Chair(cfg, clients={"anthropic-api": a, "openai-api": o}, chair_client=ch, model_fn=model, http=http)
    for _ in range(4):
        chair.step()

    msgs = bc.messages_after(conv, 0)
    assert calls == ["anthropic-api", "openai-api"]
    assert [m.participant_id for m in msgs] == [bc_id, a_id, o_id]           # authorship is the API participant's own
    assert "relay ref" in msgs[1].body and "FOR BC" in msgs[2].body
    with pytest.raises(OcpError) as e:                                        # membership enforced by OCP
        x.messages_after(conv, 0)
    assert e.value.status == 404


def test_stage_1_cli_is_read_only_and_records_one_decision(tmp_path, monkeypatch):
    monkeypatch.delenv("OCP_RELAY_DRY_RUN", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    with httpx.Client(timeout=10) as http:
        bc_id, bc = enrol(http, "BC rehearsal", "human")
        reader_id, reader = enrol(http, "OpenAI API rehearsal", "llm")
        room = http.post(BASE + "/api/conversations", headers=bc.headers,
                         json={"title": "Stage 1 synthetic rehearsal"}).raise_for_status().json()["id"]
        http.put(BASE + f"/api/conversations/{room}/members/{reader_id}", headers=bc.headers,
                 json={"role": "reader"}).raise_for_status()
        bc.post(room, "@openai-api review this synthetic fixture.")
        before = bc.messages_after(room, 0)
        monkeypatch.setenv("OCP_TEST_READER", reader.headers["Authorization"].split(" ", 1)[1])
        state = tmp_path / "state"
        participant = ApiParticipant("openai-api", reader_id, "OCP_TEST_READER",
                                     "openai", "OPENAI_MODEL", "OPENAI_API_KEY", 1, 1)
        config = tmp_path / "relay.json"
        config.write_text(json.dumps({
            "ocp_base_url": BASE, "approvers": [bc_id], "participants": [vars(participant)],
            "conversations": [room], "state_dir": str(state),
        }), encoding="utf-8")

        assert main([str(config), "--once"]) == 0
        assert main([str(config), "--once"]) == 0
        assert bc.messages_after(room, 0) == before
        audit = state / "audit.jsonl"
        events = [json.loads(line)["event"] for line in audit.read_text(encoding="utf-8").splitlines()]
        assert events.count("dry_run_would_reply") == 1
        assert "model_call" not in events
        assert "posted" not in events
        assert AuditLog.verify(str(audit))
