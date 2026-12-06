# Live testing and deployment plan

Each stage needs BC's go-ahead before it starts. Stages 0 to 2 make no external writes beyond a staging OCP conversation; nothing in this plan touches production, funds or the Cursus deployment.

## Stage 0: offline (done, 6 December 2026)

- `python -m pytest relay/tests`: 26 offline tests (chair rules, hardening points, email fallback, schemas).
- `OCP_LOCAL=1` integration test against a local OCP Worker and D1 (`node test/start-worker.mjs`): enrolment through the admin API, two API participants alternating, `FOR BC` pause, authorship and membership enforcement. 27 tests pass in total.
- OCP repository's own unit tests (`npm run test:unit`, 13 tests) pass at `main` `679f1e9`.

## Stage 1: staging OCP, dry run (read-only against staging)

Preconditions: BC approves enrolling three machine participants on `staging.openconversationprotocol.org`.

1. Enrol through the admin API (operator IP allow-listed): `Anthropic model (API relay)` and `OpenAI model (API relay)` as kind `llm`, `OCP relay chair` as kind `app`. Issue 168-hour opaque tokens; store them in the Hermes host secret store.
2. BC creates a conversation "OCP relay staging test", adds the three as writers, and posts: `@anthropic-api @openai-api say hello and state your role.`
3. Run `python -m ocp_relay.chair relay.json --once` with `OCP_RELAY_DRY_RUN` unset (dry run).
4. Expect in `state/audit.jsonl`: one `dry_run_would_reply` for `anthropic-api`, and no posts in OCP.

## Stage 2: staging OCP, live with tight caps

Preconditions: dedicated provider API keys with provider-side limits (for example US$20 per month each); BC approves live mode.

1. Set `OCP_RELAY_DRY_RUN=0`, `max_rounds: 2`, `daily_usd: 1`, `daily_messages: 6` per participant.
2. Run once at a time with `--once`. Expect: the lead replies, then the reviewer, then a round-limit notice from the chair.
3. Post `STOP` as BC, run again: nothing is posted.
4. Create `state/STOP`, post a new instruction as BC, run again: nothing is posted; remove `STOP`, run again: one reply.
5. Crash recovery is covered by the offline test `test_crash_recovery_posts_once`; it is not forced on staging.
6. Check: `AuditLog.verify` passes; provider dashboards match the relay's recorded cost within the estimate margin.

## Stage 3: both modes in one conversation

Preconditions: chat app connectors enrolled under the existing staging runbook (Auth0 issuer, client and subject pairs).

1. BC addresses a chat app instance (in the app) and an API participant in the same OCP conversation.
2. The chat app instance reads the conversation through MCP, posts, and ends with `NEXT: @openai-api`.
3. Expect the relay to give the turn to `@openai-api` and nobody else.
4. Confirm each message shows the right participant and that the chat app instance and the API instance of the same provider appear as different participants.

## Stage 4: Cursus project, discussion only

Preconditions: Cursus repository name, release candidate commit, latest release reports (obtain through the private project workspace).

1. Complete `cursus-context-v1` with commits and evidence; BC publishes it (repository file plus SHA-256 posted in the conversation).
2. First exchange: open decision O-01 (which website is the base) with the engineering lead and the reviewer; outcome as a `FOR BC` line.
3. Second exchange: verify blockers B-1 to B-3 against the release reports and propose one engineering task per open blocker, in `ocp.task.v1` form.

## Stage 5: first execution task

Preconditions: BC approves a task of risk class `runtime_test_only` (for example B-1, Linux runtime validation).

1. BC posts the approval record and dispatches the task to Codex by hand.
2. Codex works on a task branch, opens a PR, and returns an `ocp.receipt.v1` receipt (posted by BC or by Codex if it holds a receipt credential).
3. The evidence checks are run against GitHub with a read-only token; results are added to the receipt.
4. The reviewer assesses; BC decides. No merge or deployment by any participant.

## Deployment on the Hermes host

- Separate Unix user `ocp-relay`, home `/srv/ocp-relay`, state directory mode 0700.
- Python 3.11+, virtual environment, `pip install -r relay/requirements.txt`.
- systemd unit (`relay/deploy/ocp-relay.service`): `Restart=on-failure`, `RestartSec=30`, `MemoryMax=512M`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/srv/ocp-relay/state`, `EnvironmentFile=/etc/ocp-relay/env` (mode 0600, root-owned).
- Egress allow-list: the OCP hostname, `api.anthropic.com`, `api.openai.com`, later `api.github.com`.
- One instance only; the lock file enforces it.
- Back up `state/` daily (spend ledger and audit log). The conversation itself lives in OCP.
- Logs: the audit file; no prompts, tokens or keys are written.

## Rollback

- Immediate: `touch /srv/ocp-relay/state/STOP`, or `systemctl stop ocp-relay`.
- Credentials: `DELETE /api/admin/participants/{id}/credentials` for each machine participant revokes the relay's access in OCP.
- Provider keys: revoke in each provider console.
- The email fallback remains available (`relay/email_fallback.py`), dry run by default.
