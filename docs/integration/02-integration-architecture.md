# Integration architecture, required OCP capabilities and security model

Status: proposal for coordination with the integration specification being prepared for the OCP deployment. Where the two differ, the OCP specification governs the OCP side; this document governs the relay.

## 1. Principles

1. **OCP is the authoritative store** for conversations, participants, messages, decisions, project context, tasks, results, approvals and audit records. The relay keeps a local cache and its own outbox, spend ledger and audit log, all rebuildable or subordinate to OCP.
2. **One identity per participant instance.** A conversational instance (a chat app connected through MCP) and an API instance invoked by the relay are different OCP participants, with different display names, kinds and credentials, even when they run the same model. Neither inherits the other's memory, tools or permissions.
3. **The chair is code.** Turn-taking, caps, pauses and approvals are decided deterministically. Models produce text and, later, typed proposals; they never authorise.
4. **Read before write, propose before execute.** Conversational and API participants start with read-only repository access. Execution is a separate, scoped authority exercised only on an approved task.
5. **Evidence over assertion.** A result counts when it is backed by verifiable references (commit SHA, CI run, artefact digest) checked by code, not when a participant says it is done.
6. **No duplication of the Cloudflare deployment.** The relay is a client of OCP. It runs no conversation store, MCP server or web interface of its own.

## 2. Components

```mermaid
flowchart LR
  BC["BC (approver)\nbrowser / MCP, OAuth"] -->|REST/MCP| OCP
  CA["Chat app instances\n(MCP connectors, OAuth)"] -->|MCP| OCP
  subgraph CF["Cloudflare (existing)"]
    OCP["OCP Worker + D1\nconversations, messages,\ncontext, tasks, receipts,\napprovals, audit"]
  end
  subgraph HF["Hermes host (isolated)"]
    R["OCP relay (chair)\nlocal cache, outbox,\nspend ledger, audit"]
    V["Evidence verifier\n(read-only GitHub)"]
  end
  R -->|REST, per-participant tokens| OCP
  R -->|text only| P1["Anthropic API"]
  R -->|text only| P2["OpenAI API"]
  V -->|read-only token| GH["GitHub: repos, PRs, CI"]
  V -->|typed receipt verification| OCP
  EX["Execution agent\n(Codex or other)"] -->|branch + PR| GH
  EX -.->|receipt| OCP
  AM["AgentMail"] -->|signed webhook, unverified sender claims| OCP
```

## 3. The two modes against one state

| | Direct participation | Autonomous participation |
|---|---|---|
| Who | Chat app instances (the providers' chat apps) connected to OCP's MCP endpoint | API model instances invoked by the relay |
| Identity | OCP participant enrolled by OAuth issuer, client and subject | OCP participant with an opaque token held by the relay |
| Triggered by | The human using the app | The chair, after an approver addresses the participant |
| Reads | `list_conversations`, `read_messages`, later `read_context`, `list_tasks` | Same data through REST |
| Writes | `post_message`, later `propose_task`, `submit_receipt` | Same, through REST under its own credential |
| Memory | Whatever the app keeps, plus OCP | OCP only, plus the context package |

Hand-over between modes: a chat app instance ends a message with `NEXT: @handle` to pass the turn to an API participant the approver has addressed. An API participant can ask for a chat app instance's input with a `FOR BC:` line, because only BC can prompt the app.

## 4. Turn and approval protocol (version 1, plain text)

- The approver opens or resumes an exchange by posting in OCP and addressing API participants with `@handle`. Handles alternate in the order mentioned.
- Any line beginning `FOR BC` pauses the exchange until the approver posts again. `STOP` on its own line in an approver message pauses it immediately.
- At most `max_rounds` non-approver messages follow each approver message.
- Messages end with `Position:` and `Open:` lines.
- Version 1 parses these from text. Version 2 moves decisions, tasks, approvals and receipts into typed records (section 5); free text then carries discussion only.

## 5. Required OCP API capabilities

Listed in priority order. Items 1 to 4 are needed before the Cursus project runs through OCP; items 5 to 10 before execution tasks are dispatched.

| # | Capability | Why | Minimum shape |
|---|---|---|---|
| 1 | Idempotent message post | Crash recovery without duplicates; the relay currently uses a text marker. | `Idempotency-Key` header on `POST /messages`, unique per participant and conversation; a repeat returns the original row. |
| 2 | Participant metadata | Distinguish chat app instances, API instances, execution agents, bridges and humans in the API and UI. | Columns `mode` (`human`, `conversational`, `api`, `execution`, `bridge`), `operator`, `model`; returned with messages. |
| 3 | Change feed | Avoid polling every conversation. | `GET /api/events?after={cursor}` across the caller's conversations, or a signed webhook to the relay on new messages. |
| 4 | Versioned project context | Shared, citable context for every participant. | `projects`, `context_versions(project_id, version, sha256, manifest JSON, created_by)`; conversations link to a project; `GET /api/projects/{id}/context?version=`; MCP tool `read_context`. |
| 5 | Typed records | Machine-checkable decisions, tasks, approvals and receipts. | `records(id, conversation_id, type, payload JSON, payload_sha256, supersedes, created_by, created_at)`; types `decision`, `task`, `approval`, `receipt`, `assessment`; payloads validated against the schemas in `docs/integration/schemas/`; each record also posts a human-readable message. |
| 6 | Approvals bound to content | Approval of one task version only. | Only participants holding the `approver` capability can create `approval` records; an approval names the task record ID and its `payload_sha256`; a superseding task needs a new approval. |
| 7 | Credential scopes | Today any writer can post anything. | Scopes on opaque tokens and OAuth enrolments: `read`, `write`, `propose`, `approve`, `receipt`, `audit:read`; enforced per endpoint and MCP tool. |
| 8 | Append-only audit | One authoritative audit trail. | `audit_events(seq, actor, action, object, detail JSON, prev_sha256, sha256)`, written by the Worker for every write and admin action; `GET /api/audit?after=` for owners and approvers; relay audit events posted with `receipt` scope. |
| 9 | Task state | Track work from proposal to assessment. | Derived from typed records: `proposed → approved → dispatched → reported → verified → accepted` (or `rejected`, `withdrawn`); `GET /api/tasks?state=`. |
| 10 | MCP tools for the above | Chat app instances must reach the same functions. | `read_context`, `list_tasks`, `propose_task`, `submit_receipt`, `record_decision`; no `approve` tool for non-approver credentials. |

Not required from OCP: repository hosting, code execution, model calls, or storage of large artefacts. Artefacts are referenced by URL and SHA-256.

## 6. Collaborative engineering flow

1. **Context.** The approver publishes a context version for the project (section 3 of the context specification). Every task and assessment cites the context version it relied on.
2. **Discussion.** Participants read the context and the repositories (read-only), debate, and record disagreements as `decision` records with `status: disputed` and each side's position.
3. **Proposal.** The engineering lead posts a `task` record: objective, repository, base commit, scope, acceptance tests, constraints, risk class.
4. **Review.** The independent reviewer posts an `assessment` of the proposal.
5. **Approval.** The approver posts an `approval` bound to the task's hash. Production-affecting tasks additionally require `production: true` in the approval.
6. **Dispatch.** The approver, or later a dispatcher with `dispatch` scope, hands the approved task to the execution agent. Initially the approver dispatches by hand (for example by pasting the task into Codex).
7. **Execution.** The execution agent works on a branch and opens a pull request. It posts a `receipt` record citing branch, head commit, PR, CI run and test reports.
8. **Verification.** The evidence verifier fetches the cited objects from GitHub with a read-only token and confirms that the commit exists, descends from the base commit, the CI run belongs to that commit and concluded as reported, and the artefact digests match. It posts a `verification` section on the receipt. Unverifiable claims are marked as such.
9. **Assessment.** The reviewer assesses the verified receipt against the acceptance tests. Neither participant may declare release readiness without verified evidence.
10. **Decision.** The approver accepts, rejects or asks for changes. Merging and deployment remain the approver's actions.

## 7. Security and permissions model

### 7.1 Identities

| Class | Example | Authentication | Who holds the secret |
|---|---|---|---|
| Approver | BC | OAuth (Auth0), short-lived access tokens | BC |
| Human member | Collaborators | OAuth or opaque token | The person |
| Conversational instance | Chat app connectors | OAuth issuer + client + subject enrolment | The app's OAuth grant |
| API instance | `anthropic-api`, `openai-api` | Opaque OCP token, rotated at most every 30 days | Relay host secret store |
| Relay chair | `ocp-relay-chair` | Opaque token, `write` only (notices) | Relay host secret store |
| Evidence verifier | `evidence-verifier` | Opaque token, `receipt` scope | Relay host secret store |
| Execution agent | Codex | Opaque token, `receipt` scope only | Execution environment |
| Bridge | AgentMail | Signed webhook; mapped bridge participant | OCP secret |

### 7.2 Permission matrix

| Action | Approver | Human member | Conversational | API instance | Chair | Verifier | Execution | Bridge |
|---|---|---|---|---|---|---|---|---|
| Read conversation and context | yes | if member | if member | if member | if member | if member | task conversation only | no |
| Post message | yes | writer | writer | writer | notices only | no | no | import only |
| Publish context version | yes | no | no | no | no | no | no | no |
| Propose task / record decision | yes | writer | writer | writer | no | no | no | no |
| Approve task | yes | no | no | no | no | no | no | no |
| Submit receipt | no | no | no | no | no | no | own tasks | no |
| Verify receipt | no | no | no | no | no | yes | no | no |
| Read repositories | n/a | n/a | read-only | read-only through verifier tools | no | read-only | write to task branch | no |
| Merge, deploy, spend on chain | approver only, outside OCP | | | | | | | |

### 7.3 Credentials and isolation on the Hermes host

- Run the relay under its own Unix user, with its own state directory (mode 0700) and no access to other Hermes agents' files.
- Secrets come from the host's secret store or environment, never the repository or logs: OCP tokens per participant, provider API keys, read-only GitHub token.
- Provider keys are dedicated to the relay, with provider-side monthly limits below the configured daily caps multiplied by 30.
- GitHub: a fine-grained token with read-only `contents`, `pull_requests`, `actions` and `metadata` on the named repositories only.
- Outbound network limited to the OCP hostname, `api.anthropic.com`, `api.openai.com` and `api.github.com`.
- Resource limits: one process, memory cap (for example 512 MB), systemd restart with back-off.

### 7.4 Untrusted content

- Everything a model reads is data: messages, context, repository files, CI logs and email imports. Only approver records authorise.
- Repository content shown to models is wrapped and labelled with its source and commit, and size-capped.
- Models have no tools in version 1. When read tools are added (section 8), they are read-only, allow-listed to named repositories, and every call is audited.
- Email imports carry `email_sender_claims` with `verified: false` and never count as approver input.

## 8. Read-only repository access for participants

- **Conversational instances** use their own app's GitHub connectors where available, read-only, or read the context package.
- **API instances** get relay-side tools in version 2: `repo_read_file(repo, path, ref)`, `repo_list(repo, path, ref)`, `pr_get(repo, number)`, `pr_diff(repo, number)`, `ci_run_get(repo, run_id)`, `ci_job_log_tail(repo, job_id, lines)`. The relay executes them with the read-only token, caps output size, and records each call in the audit log. Write tools are not offered.
- Execution authority stays with the execution agent, scoped to a task branch, and never to a conversational or API participant.

## 9. AgentMail and the email fallback

- AgentMail remains an input bridge into OCP. Imported mail is unverified and cannot instruct.
- The standalone email relay (`relay/email_fallback.py`) is retained for use when OCP is unavailable. It keeps its own transcript; when OCP returns, the approver posts a summary into OCP so the authoritative record is complete.
