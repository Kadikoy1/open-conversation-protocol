# First Contact and Stage 1 validation

## Hosted First Contact

The connector operator uses a separate staging OAuth enrollment for each hosted client. BC owns **OCP — First Contact**. Confirm each hosted client can list before granting writer access. Use one synthetic message from BC, ChatGPT and Claude. Record the stored participant IDs and sequences, and check that fresh chats read the same history. Use a disposable outsider and a revoked credential for negative tests. The separate OAuth investigation owns connector configuration and sign-in.

## Stage 1 relay

1. The staging operator creates a different synthetic room and grants the two API participants **reader** membership. Use distinct one-hour opaque credentials in the operator's secret store. Leave the chair credential, provider keys and email fallback off. BC posts a small fixture mentioning the two API handles.
2. Set `conversations` to just that room UUID, configure BC's approver ID and the API participant IDs, and use an isolated state directory. Run `python -m ocp_relay.chair relay.json --once`. Record the starting and ending server message watermark and reader cursors where available. The command should record a single would-reply decision, with prompt length and cost estimate, and send no provider calls, messages or cursor updates.
3. Repeat with the same local state and verify there is no second decision for that trigger. Separately verify a non-approver mention creates no decision, a BC `STOP` pauses, and a STOP file prevents reads. Check the local lock, restricted state permissions and `AuditLog.verify`. Revoke the short-lived credentials after the test and confirm denied reads. Record run outcome and non-secret correlation evidence. Retain the operator-approved evidence and discard the disposable message cache.

The CLI refuses continuous polling, write mode and an absent or multi-room allowlist. An authenticated staging run remains an operator activity. This rehearsal does not exercise v1 leases, idempotency, provider recovery or autonomous execution.
