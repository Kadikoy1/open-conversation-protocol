# Relay integration decisions

The v0.1 relay runs as a one-shot read-only staging rehearsal. The v1 OCP contract owns durable conversation state and coordination. Production and autonomous operation remain on hold.

| Question | Decision |
| --- | --- |
| Budget reservations | The relay owns provider spend and uses a single durable ledger for a future single-instance pilot. Store integer micro-USD and reserve before submission; provider hard limits remain the final backstop. OCP v1 does not need a budget reservation endpoint. Before multi-host execution, move budgeting into a shared transactional service and bind reservations to OCP lease IDs. Stage 1 uses estimates only. |
| GitHub for API participants | Permit read-only evidence access after the pilot through an approved adapter scoped to named repositories, pinned SHAs and GitHub run/job IDs. Use installation credentials with least privilege, bounded results and audit records. Treat fetched content as untrusted. Keep tool access off in Stage 1. Typed responses cite registered artifact IDs. |
| Room opt-in | Stage 1 permits exactly one explicitly configured synthetic UUID. OCP v1 stores room opt-in, trigger types and approver authority server-side. Absent opt-in means no automation. |
| Turn order | Store a versioned participant order and trigger policy in OCP. The relay nominates the next eligible participant against the observed revision. OCP validates the selected participant and atomically claims the lease. A claim cannot replace the stored order. |
| Cursus evidence | The authoritative checkout is currently local. Its pinned revision and release reports are being reviewed for private publication. Import only approved references once that review clears. |

## Read-only rehearsal and later write-mode work

- OCP retains authoritative messages. Stage 1 permits only an isolated disposable cache of the synthetic room. The v1 relay consumes the per-room events feed and retains offsets and operational state. Any transient provider response must be encrypted, scoped to the room, and deleted after completion or expiry. Keep only its digest in the receipt.
- OCP v1 must complete lease, message append and event atomically with a stable idempotency key. Uncertain legacy writes and possibly billed provider calls require operator reconciliation before another attempt. A timeout or lost response may still have incurred a charge. Record provider request IDs when available. Apply explicit wall-clock deadlines and verify kill state before dispatch and completion.
- Only a verified human OCP identity can approve. Bridge imports never grant authority. Preserve author/source framing in prompts. Use structured pause, resume and escalation events in v1. Use a separately authorized durable security audit sink and retain the relay's local log for operational evidence.
- Before execution, align task/approval schemas on immutable revision, allowed tools, artifact policy, monetary and time ceilings, permitted side effects and environment. Keep risk class as a review attribute. Receipts include executor job ID, changed files, command exit codes, CI run/job IDs and registered artifact references. These schema additions require review before versioned execution is enabled.
- Keep email fallback disabled for Stage 1. Future activation requires explicit provider/inbox/thread mapping, no approval authority, and durable OCP-commit-first notification delivery.
