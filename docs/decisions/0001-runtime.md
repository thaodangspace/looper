# ADR 0001 — Execution and isolation

Accepted baseline. A process can disappear at any boundary. Preserve intent and evidence outside the model. Related: [engine](../architecture/execution-engine.md), [workers](../architecture/worker-runtime.md), [Git](../architecture/git-lifecycle.md), [scheduler](../architecture/scheduling.md).

| ID | Decision and reason | Alternative and consequence |
|---|---|---|
| 1 | Independent daemon owns all work; closing or reloading Pi must not kill it. | Session ownership or detach-on-demand saves setup but couples recovery to terminal lifetime. Pay for IPC and supervision. |
| 2 | Scheduled, goal-driven and continuous modes share trigger, completion, context and budget policies. | Three engines duplicate recovery; common policies require validating combinations. |
| 3 | Fresh by default for scheduled, hybrid for goal/continuous; allow reuse. Separate continuity from durable state. | Reuse alone risks drift; fresh alone pays repeated discovery cost. Rotation needs bounded handoff. |
| 4 | Bound each iteration with soft handoff and hard abort independent of total loop limits. | Prompt or model-defined boundaries alone cannot cap a runaway tool chain. Partial work needs inspection. |
| 5 | Reactive scheduled work, adaptive goal plans, rolling continuous backlog, import user plans. Replan on evidence. | A fixed list ages poorly; planning every turn wastes inference. Keep plan revisions. |
| 6 | Only users amend versioned contracts. Agents may change execution details within scope. | Frozen task lists impede discovery; editable acceptance invites goal drift. Impossible contracts block. |
| 7 | Daemon combines configured checks and independent fresh review; goal reviewer required by default, task reviewer configurable. | Neither self-attestation nor review alone establishes machine-testable properties. Review has a budget. |
| 8 | Detect lack of progress, rotate, diagnose, vary authorized model/strategy, split or replan, then block affected work. | Blind retries waste money; immediate global blocking strands independent work. |
| 9 | Transactional local checkpoints plus operation journal and fresh recovery advice. Reconcile before retry. | Resuming blindly repeats effects; Git rollback cannot undo remote operations. Ambiguity can require a human. |
| 10 | Git worktree per loop; no shared-directory or sandbox provider in the baseline. | Shared paths risk user edits; VM support is expensive. Git required, setup and disk costs remain. |
| 11 | Local, publish PR (default), or explicitly enabled auto-merge. Commit verified tasks, not every attempt. | A single policy cannot serve offline and CI flows. Publication requires remote authentication and visible review of intent. |
| 12 | Periodically merge base at safe boundaries and recheck before verification/merge. | Frozen bases drift; rebase rewrites published history. Accept merge commits and conflict handling. |
| 13 | Default one implementation worker per loop, opt-in parallel isolated worktrees, serial integration. | Shared parallel writers corrupt attribution; extra worktrees consume disk and require merged-result checks. |
| 14 | Fork a dedicated Pi SDK process for each worker. | CLI/RPC limit bespoke lifecycle control; in-process sessions share daemon failure fate. Own a small worker protocol. |
| 15 | Snapshot selected worker profiles instead of cloning the live TUI or discarding useful providers. | Explicit selection costs configuration; excludes recursive orchestration, not a sandbox. |
| 16 | Inherit startup model if available, route by role, escalate/fallback only over configured choices. | One model cannot cover cost and availability trade-offs. No implicit provider change; missing choices pause work. |
| 17 | Reserve across optional global, lifetime, day, hour and iteration limits; account for all roles. | Lifetime caps alone break renewable work; windows alone cannot cap total exposure. In-flight billing may overrun estimates. |
