# Shared project context and record schemas

## 1. Project context

A project context is a versioned, immutable package that every participant reads before contributing and cites when proposing or assessing work. It replaces "what each model remembers" with one shared reference.

### 1.1 Contents

A context version consists of a manifest (`schemas/context-manifest.json`) and, optionally, attached documents referenced by URL and SHA-256. The manifest holds:

| Field | Content |
|---|---|
| `project`, `version`, `previous_sha256` | Identity and chain to the previous version |
| `objectives` | What the project must achieve, in order of priority |
| `repositories` | Repository, role, default branch, named branches with head commits, access level |
| `sections` | Architecture, phases completed, validation evidence, constraints, glossary, each with sources |
| `decisions` | Decisions in force, with rationale, who decided and when; superseded and disputed decisions kept |
| `blockers` | Open release blockers with status `open`, `resolved` or `unverified` and the evidence for that status |
| `acceptance_criteria` | Deployment and release acceptance criteria with how each is verified |

### 1.2 Rules

- Versions are immutable. A change publishes a new version whose `previous_sha256` is the SHA-256 of the previous manifest in RFC 8785 (JCS) canonical form.
- Only the approver publishes a version. Participants propose changes as messages or decision records.
- Every task, receipt and assessment cites the `context_version` it relied on.
- A blocker's status changes only with evidence: a CI run, report or commit reference. A status without evidence is `unverified`.
- Commit references are full 40-character SHAs, not branch names, so the context does not drift when branches move.
- Size: the manifest stays under 100 KB. Longer material is attached by reference; the relay passes participants the manifest plus excerpts within its context budget.

### 1.3 Storage

Until OCP implements capability 4 (versioned project context), the manifest is kept in the project repository at `ocp/context/v{n}.json`, its SHA-256 posted by the approver in the project conversation, and the relay configured to pass it to API participants (`context_files`).

## 2. Records

Each record type has a JSON Schema (draft 2020-12, no additional properties) in `schemas/`. Hashes are SHA-256 over the JCS canonical form of the payload.

| Schema | Created by | Purpose |
|---|---|---|
| `engineering-task.json` (`ocp.task.v1`) | Engineering lead or any writer | A bounded piece of work: repository, base commit, scope in and out, acceptance tests, constraints, risk class, execution limits (`may_merge`, `may_deploy` and `may_spend` are fixed to `false`), recorded dissent |
| `approval.json` (`ocp.approval.v1`) | Approver only | Approves, rejects or requests changes to one task version, bound by `task_sha256`; `production` must be `true` for any production effect |
| `execution-receipt.json` (`ocp.receipt.v1`) | Execution agent | What was done: branch, head commit, PR, CI runs, per-acceptance-test results with evidence, deviations, open issues; plus a `verification` block added by the evidence verifier |
| `assessment.json` (`ocp.assessment.v1`) | Independent reviewer | Verdict on a task, receipt, decision or context version, with graded findings and an explicit `release_readiness` that can be `ready_subject_to_approval` only with cited evidence |
| `decision.json` (`ocp.decision.v1`) | Any writer; outcome by approver | A question, each participant's position and evidence, status (`proposed`, `disputed`, `decided`, `superseded`) and outcome |

Worked examples that validate against the schemas are in `examples/`.

## 3. Task lifecycle

```
proposed ──assessment──▶ proposed ──approval──▶ approved ──dispatch──▶ dispatched
   │                                   │                                   │
   └──superseded by new version        └──rejected / changes_requested     ▼
                                                                    reported (receipt)
                                                                           │ verifier
                                                                           ▼
                                                              verified ──assessment──▶ accepted | rejected
```

- A task is executed only after an approval whose `task_sha256` matches the task as proposed. Editing the task produces a new version that needs a new approval.
- `risk_class` sets the review depth: `docs` and `non_runtime` need one assessment; `runtime_test_only` and `runtime_staging` need an assessment of the proposal and of the receipt; `production` additionally needs `production: true` in the approval and is outside the execution agent's authority in any case (`may_deploy` is always `false`).
- A receipt is never accepted on the reporter's word. The verifier's checks (`commit_exists`, `descends_from_base`, `pr_head_matches`, `ci_run_commit_matches`, `ci_conclusion_matches`, `artifact_digest_matches`, `branch_scope_respected`) are recorded with `pass`, `fail` or `unverifiable`, and the reviewer assesses with those results in view.
