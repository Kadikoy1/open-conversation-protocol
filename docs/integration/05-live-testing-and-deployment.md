# Live testing and deployment plan

Each stage needs BC's go-ahead before it starts. Stage 0 uses disposable local fixtures. Stage 1 reads the staging room prepared by the operator. Production, funds and the Cursus deployment remain on hold.

## Stage 0: offline (done, 6 December 2026)

- `python -m pytest relay/tests`: 26 offline tests (chair rules, hardening points, email fallback, schemas).
- `OCP_LOCAL=1` integration test against a local OCP Worker and D1 (`node test/start-worker.mjs`): enrolment through the admin API, two API participants alternating, `FOR BC` pause, authorship and membership enforcement. 27 tests pass in total.
- OCP repository's own unit tests (`npm run test:unit`, 13 tests) pass at `main` `679f1e9`.

## Stage 1: read-only staging rehearsal

Follow [the Stage 1 procedure](06-first-contact-and-dry-run-tests.md). BC owns the synthetic room. Use two short-lived reader credentials. No chair or provider credentials are needed.

## Stage 2: future write-mode validation

Keep this stage on hold. A future approved release must first provide OCP leases and idempotent completion, budget and provider reconciliation controls, and typed escalation as described in [the architecture decisions](08-stage-1-architecture-decisions.md). Stage 1 supplies no live-mode command.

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
- systemd example (`relay/deploy/ocp-relay.service`): one-shot dry run only, `MemoryMax=512M`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/srv/ocp-relay/state`, `EnvironmentFile=/etc/ocp-relay/env` (mode 0600, root-owned).
- Stage 1 egress allow-list: the OCP staging hostname only.
- One instance only; the lock file enforces it.
- Retain approved audit evidence and discard the disposable Stage 1 message cache.
- Logs: the audit file; no prompts, tokens or keys are written.

## Rollback

- Immediate: `touch /srv/ocp-relay/state/STOP`, or `systemctl stop ocp-relay`.
- Credentials: `DELETE /api/admin/participants/{id}/credentials` for each machine participant revokes the relay's access in OCP.
- Provider keys: revoke in each provider console.
- Keep the standalone email fallback disabled.

