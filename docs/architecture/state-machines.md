# State machines

Persist requested state separately from observed state. Reject illegal transitions with current version and reason; do not silently coerce them. Each accepted transition and its audit event commit together. States below are public semantics; internal transient flags must not bypass guards.

| Aggregate | Normal transitions | Exceptional paths and guards |
|---|---|---|
| Loop | `DRAFT → ACTIVE ↔ WAITING`; goal success → `COMPLETED` | Confirmation activates. Waiting means timer, empty backlog or budget window, with a wake condition. `PAUSING → PAUSED` drains; explicit resume rechecks guards. `BLOCKED` requires resolution; `STOPPING → STOPPED` cancels future admission. |
| Run | `QUEUED → RUNNING → VERIFYING → SUCCEEDED` | A failed check returns to running for bounded remediation. Unresolved prerequisites → `BLOCKED`; final non-retryable failure → `FAILED`; stop → `CANCELLED` after reconciliation. Pausing holds the same run ID. |
| Task | `PENDING → READY → RUNNING → VERIFYING → VERIFIED` | Dependencies must be valid. Failed verification or handoff may return to ready. Escalation exhaustion → `BLOCKED`. `SKIPPED` only for permitted optional nodes; `SUPERSEDED` retains history. |
| Iteration | `RESERVED → RUNNING → CHECKPOINTING → FINISHED` | Soft limit requests handoff; hard limit, failed heartbeat or crash → `INTERRUPTED → RECONCILING → RECOVERED` or `BLOCKED`. No reused ordinal. Cancel an undispatched reservation explicitly. |
| Worker | `STARTING → IDLE → BUSY → IDLE → EXITED` | Revoke stale ownership before replacement. A lost child becomes `LOST` until process and workspace are reconciled. Never infer success from exit code alone. |
| Evidence validity | `VALID → STALE → REVERIFY` or `REWORK` | An unresolved effect becomes `BLOCKED`. Only new assessment can restore validity. Historical success remains attached to the earlier revision. |
| Delivery | `LOCAL → PUBLISHING → DRAFT → AWAITING_REVIEW → MERGED` | Local-only ends at LOCAL. Feedback → `REVISING → DRAFT` or awaiting review after checks. `CLOSED` seals unmerged work. Unknown effects, timeout or exhausted revisions → `BLOCKED`. |

## Aggregation and control precedence

- One blocked task does not block independent ready work. Block the run when no permitted route remains; a known impossible contract blocks the loop. Do not spin on empty queues. Scheduled and continuous success end a **run**, not the loop. Goal completion requires current verification and no outstanding required work, not PR merge.
- Delivery monitoring may outlive execution. Revisions create linked remediation work with fresh evidence, not a rewrite of the completed run. Pause/stop also quiesce automated delivery writes. Preserve pending remote reconciliation; never close PRs implicitly.
- Stop outranks pause, pause outranks scheduled or retry wakeups. Resume cannot resurrect stopped work. Reopening a completed objective requires a new user action and a new execution record. Emergency stop revokes leases and interrupts workers; unresolved effects stay fenced even after the UI reports dispatch stopped.
- Crash recovery is a barrier, not implicit permission to run. Reconcile old ownership, then obey the latest desired state, contract and budget. A late completion cannot override stop, newer work or a changed contract.
