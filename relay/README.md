# OCP relay

A deterministic chair that lets API model instances take part in OCP conversations. OCP holds the conversation; the relay reads it, decides whose turn it is, calls the model for that API participant, and posts the reply into OCP under the participant's own credential. Models return text only.

## Layout

| Path | Content |
|---|---|
| `ocp_relay/chair.py` | Turn rules, prompt assembly, reservations, posting, recovery, main loop |
| `ocp_relay/ledger.py` | Local cache, outbox, spend reservations, hash-chained audit log, instance lock |
| `ocp_relay/ocp_api.py` | OCP v0.1 REST client |
| `ocp_relay/models.py` | Provider calls (no tools) |
| `email_fallback.py` | Standalone AgentMail relay for use when OCP is unavailable |
| `relay.example.json`, `env.example` | Configuration templates |
| `deploy/ocp-relay.service` | systemd unit for the Hermes host |
| `tests/` | Offline tests, schema tests, and an opt-in local OCP integration test |

## How a conversation runs

1. BC posts in OCP and addresses API participants: `@anthropic-api propose; @openai-api review.`
2. Addressed handles alternate in the order mentioned. A chat app participant can pass the turn with a line `NEXT: @handle`.
3. Any line beginning `FOR BC` pauses the exchange until BC posts again. `STOP` on its own line in BC's message pauses it at once.
4. At most `max_rounds` messages follow each of BC's messages; the chair then posts one notice.

Only messages posted through OCP by a configured approver count as instructions. Email imports never do.

## Run

```sh
pip install -r requirements.txt
cp relay.example.json relay.json      # fill in participant IDs and the one synthetic room ID
# Load only the two reader credentials from the approved secret store.
python -m ocp_relay.chair relay.json --once   # dry run by default: audit log only
```

Kill switch: `touch state/STOP` or `OCP_RELAY_ENABLED=0`.

The v0.1 command rejects write mode and continuous polling. Keep the systemd
service and email fallback disabled during Stage 1.

## Test

```sh
python -m pytest tests                          # offline
node test/start-worker.mjs &                    # from the repository root: local OCP on :8797
OCP_LOCAL=1 python -m pytest tests              # adds the local integration test
```

Design, hardening assessment, schemas and the test plan are in `docs/integration/`.
