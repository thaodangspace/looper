# Delivery roadmap

All milestones are planned, not shipped. Read each spec for required behavior and acceptance. Execute M0–M2 in order with one fresh phase at a time. Later outlines must be refined into exact paths, APIs, tests and gates against the preceding release. No outline is permission to implement.

| Release | User-visible result | Plan maturity |
|---|---|---|
| [M0 Foundation](plans/00_spec_foundation.md) | An isolated daemon answers typed local requests and recovers durable receipts. | [Executable](plans/00_impl_foundation.md) |
| [M1 First loop](plans/01_spec_first-loop.md) | One local goal in a dedicated Git worktree, fresh bounded attempts, verification and CLI control. | [Executable](plans/01_impl_first-loop.md) |
| [M2 Autonomous engine](plans/02_spec_autonomous-engine.md) | Ordered plans, adaptive scoped work, escalation and crash recovery. Eligible for evaluation. | [Executable](plans/02_impl_autonomous-engine.md) |
| [M3 Long running](plans/03_spec_long-running.md) | Scheduled and continuous runs, context strategies, scoped retrieval and renewable budgets. | [Outline](plans/03_impl_long-running.md) |
| [M4 Delivery](plans/04_spec_delivery.md) | GitHub PRs, CI and human review lifecycle. | [Outline](plans/04_impl_delivery.md) |
| [M5 Interaction](plans/05_spec_interaction.md) | Pi extension, dashboard, supervisor, interventions and local alerts. | [Outline](plans/05_impl_interaction.md) |
| [M6 Workflows](plans/06_spec_workflows.md) | Templates, DAGs, parallel execution, typed artifacts and selective invalidation. | [Outline](plans/06_impl_workflows.md) |
| [M7 Hardening](plans/07_spec_hardening.md) | Supervised services, safe releases, complete tracing, resource controls and retention. | [Outline](plans/07_impl_hardening.md) |
| [M8 Optional retrieval](plans/08_spec_retrieval.md) | Opt-in embeddings with lexical fallback. | [Outline](plans/08_impl_retrieval.md) |

## Bootstrap without circular dependencies

- M0 supplies foreground daemon entry, isolated homes, single ownership, minimal trace, fault harness and offline scripts. No login service installation yet.
- M1 supplies fresh context, single-slot admission, conservative global/lifetime/attempt caps, checkpoints, basic CLI and local commit verification. M2 adds limited plan import, independent diagnosis, restart reconciliation and real readiness evidence. M2 uses sequential tasks, not M6 reusable DAG syntax.
- Up through M3, expose local-only Git policy explicitly. M4 introduces the PR default for **new** configurations, never upgrades existing snapshots. M5 improves UX rather than introducing the first emergency stop. M6 generalizes artifacts beyond the checkpoint references already required.
- Test M2 under a manually isolated immutable candidate with a separate development home. M7 automates installation and replacement; no M2 worker may operate on the active release. Run repeated goal fixtures for soak, not an unimplemented continuous scheduler.
- After each release: assess evidence and [readiness](quality/self-hosting-readiness.md), record deviations, reconcile ADRs and API drift, and refine the next plan. If self-hosting is denied, proceed manually. No self-promotion.
