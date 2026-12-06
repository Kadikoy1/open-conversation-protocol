# OCP relay integration

Prepared 6 December 2026 for coordination with the OCP deployment and its integration specification. The relay is an orchestration component that uses OCP as its authoritative store; it does not replace or duplicate any part of the Cloudflare deployment.

| Deliverable | File |
|---|---|
| Relay hardening assessment | `01-relay-hardening-assessment.md` |
| Proposed integration architecture | `02-integration-architecture.md` (sections 1 to 4, 6, 8, 9) |
| Required OCP API capabilities | `02-integration-architecture.md` section 5 |
| Security and permissions model | `02-integration-architecture.md` section 7 |
| Shared project context specification | `03-shared-context-and-records.md` section 1, `schemas/context-manifest.json` |
| Engineering task and execution receipt schemas | `03-shared-context-and-records.md` section 2, `schemas/`, `examples/` |
| Synthetic context example | `examples/context.example.json` |
| Live testing and deployment plan | `05-live-testing-and-deployment.md` |
| First Contact and read-only rehearsal | `06-first-contact-and-dry-run-tests.md` |
| Review of integration specification | `07-review-of-relay-integration-v1.md` |
| Accepted decisions and deferred implementation | `08-stage-1-architecture-decisions.md` |
| Hardened relay | `relay/` |
