---
title: Looper M2 autonomous engine
milestone: M2
spec: 02_spec_autonomous-engine.md
status: ready-after-M1
---
# M2 implementation plan

## Phase order

1. Plan import → 2. Adaptive planning → 3. Sequential execution → 4. Escalation and routing → 5. Recovery → 6. Diagnostics and controls → 7. Simulation and chaos → 8. Readiness evidence. [Specification](02_spec_autonomous-engine.md).

## Cross-cutting rules

Review [AGENTS.md](../../AGENTS.md), M0/M1 evidence, actual APIs and [invariants](../quality/invariants.md) before implementation. One fresh child per phase, independent gate and one scoped commit. `P` means `packages/`; braces list exact file alternatives. Also allow required package barrels, manifest and lock changes only. Never change stable runtime, parent repo or live services. One sequential writer; do not import M6 parallelism. Local-only delivery. Offline tests use a disposable home and owned process tree; no live provider without explicit permission and cap. Hand off exact interfaces, tests, evidence and unresolved risks. Correct plan drift before delegation. Human authorization, not a phase commit, controls self-hosting.

## Phase 1 — Ordered plan compiler

Objective: import the plan-runner subset without altering the original. Depends on: M1 control path. Read [engine](../architecture/execution-engine.md).

Files: `P/core/src/plan.ts`, `P/protocol/src/loops.ts`, `P/daemon/src/{import-plan,preview,server}.ts`, `P/client/src/client.ts`, `P/cli/src/loops.ts`, `tests/fixtures/plans/{ordered,ambiguous}.md`, `tests/unit/import-plan.test.ts`.

Steps:
1. Define `PlanRevision`, stable task IDs, required edges, scope, checks and `compileOrderedPlan`. Parse frontmatter, phase order, cross-cutting rules and ordered phase sections. Preserve original bytes/digest and explicit restrictions in preview. Reject outlines, ambiguous dependencies, unsupported checks, stale locks and missing criteria rather than inventing behavior.
2. Support preview only for `start --plan <file>` until phase 3 wires the scheduler. Reject start with `UNAVAILABLE` in the daemon even for `--yes` or direct API requests. Test that no run, lease, worktree or outbox entry is created. Capture approved verification commands as concrete argv sequences; do not evaluate arbitrary Markdown, shell syntax or file includes. Show unsupported command forms for user resolution. Revalidate digest at start.
3. Test three phases, altered source, duplicate IDs, cycle, absent step, changed order, skipped review and attempted command execution during import. Assert the source is byte-identical after preview.

Verification: `pnpm build && pnpm exec vitest run tests/unit/import-plan.test.ts` — valid order preserved; ambiguous/unsafe input requires resolution. Deliver importer and fixtures.

## Phase 2 — Adaptive plan revisions

Objective: permit bounded changes without changing obligations. Depends on: 1. Read [domain](../architecture/domain-model.md).

Files: `P/core/src/{plan,planning}.ts`, `P/protocol/src/worker.ts`, `P/daemon/src/{planner,storage/migrations,storage/plans}.ts`, `tests/unit/plan-delta.test.ts`, `tests/integration/planner.test.ts`.

Steps:
1. Journal initial plan and versioned `PlanDelta` with expected revision, rationale and provenance. Validate the complete proposed graph transactionally: no cycles, missing edges, deleted mandatory nodes, altered acceptance or scope expansion.
2. Run a bounded planner role for natural-language goals and on explicit failure events. Apply deltas for add, split, reorder permitted work and supersede. Preserve lineage and failed attempts. Offer a deterministic single-task route when no refinement is needed.
3. Prove concurrent stale proposals conflict. Planner exhaustion or malformed outputs produce a bounded failure, not an empty successful plan. Audit rejected changes without exposing secrets.

Verification: `pnpm build && pnpm exec vitest run tests/unit/plan-delta.test.ts tests/integration/planner.test.ts` — I01 and A2.1 graph constraints enforced. Deliver atomic plan store.

## Phase 3 — Sequential task dispatch and verification

Objective: independently verify each imported phase and the integrated goal. Depends on: 2. Read [state machines](../architecture/state-machines.md).

Files: `P/core/src/{dispatch,verification,lifecycle}.ts`, `P/daemon/src/{runner,verify,context,git/commit,storage/loops,storage/plans,admission,server,preview}.ts`, `P/cli/src/loops.ts`, `tests/integration/ordered-run.test.ts`, `tests/simulation/dispatch.test.ts`.

Steps:
1. Enable plan admission only after binding confirmation to the compiled revision and source digest. Persist the validated nodes and run in one admission transaction instead of the M1 placeholder task. Refuse changed source after preview; test actual CLI start, replay and partial-import rollback. Select the next valid ready node deterministically. Keep one active writer. A blocked branch leaves independent nodes eligible. Distinguish waiting from impossible obligations. Use fresh sessions per imported phase and context with exact prior APIs and warnings.
2. Enforce approved changed-path boundary, target checks and independent phase review before commit. Every changed phase has one attributable commit; do not fabricate empty commits. Persist verified phase references and advance only after acceptance. Check final integrated tree and all required goal evidence separately.
3. On failed evidence generate bounded remediation. Test a late result, changed input during review and a worker claiming success despite failed verification. Verify dependent work is not admitted early.

Verification: `pnpm build && pnpm exec vitest run tests/integration/ordered-run.test.ts tests/simulation/dispatch.test.ts` — three verified phase results in order, F13 negatives fail closed. Deliver ordered dispatch and goal verification.

## Phase 4 — Stuck detection and provider resilience

Objective: make failure finite and explainable. Depends on: 3. Read [scheduling](../architecture/scheduling.md) and [worker profiles](../architecture/worker-runtime.md).

Files: `P/core/src/{progress,routing,budget}.ts`, `P/daemon/src/{runner,admission,planner,config,storage/migrations,storage/progress,storage/ledger,workers}.ts`, `P/worker/src/{pi-adapter,resources}.ts`, `P/protocol/src/worker.ts`, `tests/simulation/{escalation,routing}.test.ts`.

Steps:
1. Implement persisted comparable failure fingerprints, changing test results, rejection criteria, reverts and last verified progress. Keep tier and counters per task lineage. Progress can change a streak, not reset absolute caps.
2. Implement bounded fresh handoff → diagnostic role → authorized alternative model/strategy → split/replan → blocked. Record unsupported tiers. Distinguish global impossibility from a local blocked branch. Reserve planner, reviewer and diagnostic usage.
3. Resolve selected role models, immutable fallback lists and scoped provider backoff. Persist next eligible time; do not retry on every poll. Model change implies fresh session. Test no fallback, pricing uncertainty, window transition with outstanding usage and exhaustion across retries. Window accounting primitives here precede M3 calendar automation.

Verification: `pnpm build && pnpm exec vitest run tests/simulation/escalation.test.ts tests/simulation/routing.test.ts` — F11/F12; finite escalation, no unauthorized model or budget reset. Deliver policies and audit reasons.

## Phase 5 — Crash reconciliation

Objective: restart without duplicate writes or ambiguous replay. Depends on: 4. Read [persistence](../architecture/persistence.md) and [Git lifecycle](../architecture/git-lifecycle.md).

Files: `P/core/src/recovery.ts`, `P/daemon/src/{main,reconcile,checkpoint,workers,runner,storage/operations,storage/leases,storage/ledger,git/commit}.ts`, `tests/chaos/{commit-recovery,restart}.test.ts`.

Steps:
1. Add `reconcileStartup` before new admissions. Revoke old epochs, verify child and descendant ownership, inspect manifests and compare actual HEAD/index/tree/dirty state. Preserve all unaccounted-for work. Never use PID alone to kill another process.
2. Match effect intents to observed commits by operation identity, parent and content. Treat unresolved opaque tool effects as blocked. Reconcile reservation receipts and current desired state. Use bounded fresh recovery advice with validated outcomes; never allow the model to bypass uncertainty. Resume only a proven safe point.
3. Kill after commit before receipt, during handoff and during restart itself. Restart twice, including a simulated twelve-hour absence while paused. Assert one logical run and commit, no orphan process, no leaked ownership and no state loss.

Verification: `pnpm build && pnpm exec vitest run tests/chaos/commit-recovery.test.ts tests/chaos/restart.test.ts` — F10/F14 including unknown effect block. Deliver restart barrier.

## Phase 6 — Operator evidence and intervention

Objective: diagnose and stop unattended work from another terminal. Depends on: 5. Read [interaction](../architecture/interaction.md).

Files: `P/protocol/src/loops.ts`, `P/daemon/src/{controls,server,redaction,diagnostics}.ts`, `P/client/src/client.ts`, `P/cli/src/loops.ts`, `tests/integration/diagnostics.test.ts`, `tests/chaos/emergency.test.ts`.

Steps:
1. Include lineage, current role, model reason, attempt usage, blocked dependency, check evidence and unresolved actions in bounded inspection and log responses. Redact before persistence and transport.
2. Confirm persisted pause, resume and stop against active diagnosis, recovery, pending retries and idle work. Emergency stop fences before abort and reports outstanding effects explicitly. Avoid stale UI success.
3. Seed secret canaries and mock private content; inspect events, persisted output, logs and exported DTOs. Exercise a second client while the first disconnects.

Verification: `pnpm build && pnpm exec vitest run tests/integration/diagnostics.test.ts tests/chaos/emergency.test.ts` — F15, I10 and inspectable recovery. Deliver operator evidence surfaces.

## Phase 7 — Accelerated regression suite

Objective: demonstrate offline reliability over long histories. Depends on: 6. Read [fault matrix](../quality/failure-scenarios.md).

Files: `tests/support/{simulation,invariants}.ts`, `tests/simulation/long-history.test.ts`, `tests/chaos/recovery-matrix.test.ts`, `docs/quality/m2-fault-evidence.md`.

Steps:
1. Use the real pure engine with deterministic IDs, seeded failures, time jumps and scripted workers. Drive at least 10,000 iterations across disposable goals. Check invariants after every transition; count completed iterations, not scheduler ticks. Record reproducible failure seeds.
2. Compare bounded context at start and end, ledger totals, orphan detection, stalled branches, persistent user controls and replay behavior. Include deliberate invalid fixtures proving invariant checks can fail.
3. Map F01–F15 to actual assertions and artifacts. Exercise real SQLite/process/Git barriers for critical persistence cases; mark scripted provider coverage separately.

Verification: `pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos` — all critical offline gates pass, zero unresolved invariant failures. Deliver measured offline report.

## Phase 8 — Self-hosting candidate evaluation

Objective: make a human promotion decision possible, never automatic. Depends on: 7. Read [readiness](../quality/self-hosting-readiness.md) and [release lifecycle](../architecture/service-lifecycle.md).

Files: `package.json`, `tests/soak/goals.test.ts`, `tests/e2e/coding-tasks.test.ts`, `tests/support/live.ts`, `docs/quality/{m2-readiness,candidate-operation}.md`.

Steps:
1. Add an opt-in `test:soak` for repeated local goal fixtures over at least 24 real hours. Observe resources, process ownership, restarts, control responsiveness and ledger integrity. Define safe stop and teardown. No artificial clock qualifies.
2. Add three distinct real coding tasks with independent evidence under explicit live provider caps. Document candidate snapshot, separate home and dev checkout procedure, costs, test artifacts and human fallback. Never install or upgrade a system service here.
3. Deliver the evidence harness and an initially pending report. Only after the parent commits this phase and records the phase locks, build a clean, detached candidate from a named SHA in isolation. Rerun all gates on that same SHA; keep evidence outside the candidate, with exact commands and limitations. Record pass/fail/pending in a separate documentation-only follow-up referencing that SHA. Never attribute pre-commit results to a future commit. Only the user can authorize live cost, elapsed soak or a trust-level transition.

Verification: `pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos` — required offline. Separately after explicit consent: `LOOPER_LIVE=1 pnpm test:e2e` with configured model/caps and `LOOPER_SOAK=1 pnpm test:soak`. Unrun gates must be pending. Deliver the candidate report; even a full pass grants no automatic promotion.
