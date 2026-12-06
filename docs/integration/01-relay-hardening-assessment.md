# Relay hardening assessment

Scope: the email relay delivered on 6 December 2026 (version 0) and the OCP-backed relay in `relay/ocp_relay/` (version 1). Version 1 keeps the deterministic chair: plain code decides turns; models only return text.

## Summary

Version 0 used email as both the transport and the conversation store. Its two material weaknesses were that it trusted the email `From` header as proof that an instruction came from the approver, and that a crash between the model call and the send could lose or duplicate a reply. Version 1 moves the conversation into OCP, where every author is an enrolled, authenticated participant, and adds an outbox, spend reservations, an instance lock and a hash-chained audit log. Version 0 remains as `relay/email_fallback.py`, with sender authentication labels enforced and dry run on by default.

## Findings and fixes

| # | Requirement | Version 0 finding | Version 1 position | Test |
|---|---|---|---|---|
| 1 | Unique conversation identifiers | Conversations keyed by normalised email subject; two threads with the same subject merged. | OCP conversation UUIDs. Turn keys are `conversation:trigger_seq:handle`. | `test_alternation_pause_and_resume` |
| 2 | Authenticated human instructions | Approver identified by `From` address, which is a sender claim, not proof. | Only messages posted through OCP by a configured approver participant count. Messages imported by the AgentMail bridge (`source = agentmail`) never count, even if they carry the approver's address. The email fallback ignores approver mail carrying AgentMail's `unauthenticated` label. | `test_only_authenticated_approver_opens_or_resumes`, `test_unauthenticated_approver_mail_ignored` |
| 3 | Strict dry run | Dry run was opt-in and still wrote state. | Dry run is the default (`OCP_RELAY_DRY_RUN` must be `0` to act). In dry run the relay reads OCP and writes only the local audit log: no reservation, model call, post, notice or cursor update. | `test_dry_run_is_strict` |
| 4 | Pre-call spending reservations | Spend counted after the call; concurrent turns could exceed the cap. | Before each call the relay reserves the worst-case cost (estimated input at 3 characters per token plus the full output allowance) inside an `IMMEDIATE` SQLite transaction and checks it against the daily cap. Reconciled at actual token usage afterwards. Failed or interrupted calls stay counted at the reserved amount. | `test_budget_reservation_blocks_before_call` |
| 5 | Input and output context limits | Whole transcript sent; no output bound beyond `max_tokens`. | Input budget in characters (`max_input_chars`). The first message and the approver's latest message are always kept; older messages are dropped newest-first with an "omitted" note. Project context capped separately. Output capped by `max_output_tokens` and by OCP's 24,000-character body limit, with a visible truncation note. | `test_context_limit_and_body_limit` |
| 6 | Persistent outbox and crash recovery | None. | Outbox states `reserved → generated → posted` (or `abandoned`). On restart: `reserved` rows are abandoned with cost retained; `generated` rows are matched against OCP history by a `relay ref` marker and posted only if absent. | `test_crash_recovery_posts_once` |
| 7 | Idempotent processing | Digest of last message only; reprocessing possible after restart. | One outbox base key per turn; a turn already reserved, generated or posted is never re-run. At most two attempts per turn. OCP v0.1 has no idempotency key on `POST /messages`; the `relay ref` marker covers the gap until OCP adds one (required capability 1). | `test_crash_recovery_posts_once` |
| 8 | Kill switch before external actions | Checked once per poll. | Checked before reservation, before the model call, before each post and before each notice. `state/STOP` file or `OCP_RELAY_ENABLED=0`. | `test_stop_line_and_kill_switch` |
| 9 | Concurrent relay instances | Two instances would both reply. | Exclusive non-blocking file lock in the state directory; a second instance exits. Reservation uses `BEGIN IMMEDIATE`, so even two processes sharing the database cannot reserve the same turn. | `test_instance_lock_and_audit_chain` |
| 10 | Audit logging | stdout only. | Append-only JSON lines in `state/audit.jsonl`, each entry carrying the SHA-256 of the previous line, fsynced per write. Records start, stop, decisions in dry run, reservations, model calls (tokens and cost, not prompts), posts (body hash), notices, recoveries, halts and errors. `AuditLog.verify` detects alteration. Posting audit events to OCP awaits required capability 6. | `test_instance_lock_and_audit_chain` |
| 11 | Prompt injection and unauthorised instructions | Transcript passed as plain text. | Messages are wrapped as `<message ... approver="yes|no" source="ocp|email-bridge-unverified">` with closing tags escaped. The system prompt states that only `approver="yes"` messages are BC's. Models have no tools, so injected text cannot cause an action. Control syntax (`@handle`, `STOP`) is read only from approver messages; `NEXT:` hand-overs are read only from OCP-authenticated participants and only to handles the approver addressed. Approvals of tasks will be accepted only as typed approval records from approver participants (see the integration architecture). | `test_only_authenticated_approver_opens_or_resumes`, `test_handover_from_conversational_participant` |

## Residual risks

- **Duplicate post window.** If OCP accepts a post but the response is lost, recovery finds the post by its marker. If the history read also fails, the turn stays `generated` and is retried later; it is never re-generated. A duplicate requires OCP to accept a post whose history then disappears, which D1 does not do.
- **Cost estimate.** The reservation estimate is conservative for English text but providers bill by their own tokenisers. Provider-side spend limits on each API key remain the hard cap.
- **Local state loss.** Losing `state/` loses the spend ledger and audit log. The conversation itself is in OCP. Back up `state/` with the host.
- **Approver account compromise.** OCP identifies the approver by credential or OAuth enrolment. A stolen approver token can instruct the relay. Use OAuth with short-lived tokens for the approver and keep the opaque-token path for machine participants only.
- **Email fallback.** Sender authentication labels reduce spoofing but do not prove the approver wrote the message. Use the fallback only when OCP is unavailable, and never for approvals.

## Tests

`python -m pytest relay/tests` runs 26 offline tests (chair, email fallback, schemas). `OCP_LOCAL=1` with a local Worker (`node test/start-worker.mjs`) adds an integration test that enrols participants through the admin API, runs the chair against the real Worker and D1, and checks authorship and membership enforcement. All 27 pass on 6 December 2026.
