# M2 specification — Autonomous engine

**Outcome:** A confirmed local goal or ordered implementation plan can advance across bounded tasks, detect non-progress, recover interrupted work and generate readiness evidence. Requires M1; does not automatically grant self-hosting.

## Required behavior

- AUT1: `start --plan <file>` imports documented ordered phases, preserving source digest, required order, acceptance, path boundaries and checks. Preview ambiguities and block an unrepresentable plan. A natural-language goal may ask a budgeted planner to propose tasks. Atomic validation rejects cycles, missing references and weakened obligations. Preserve plan deltas and why they occurred. Do not modify the user plan to track execution.
- AUT2: Single writer with sequential task dispatch. Respect dependencies, permit independent ready work past a blocked branch, and expose a finite no-progress path. Persist failure fingerprints, verification movement and per-lineage budgets. Escalate per [engine](../architecture/execution-engine.md), including diagnostics, authorized alternatives and scoped replanning. Provider quota waits must not exhaust logical failure tiers. No spin on impossible work.
- AUT3: Enforce required per-phase checks and independent verification before accepting each imported phase commit. Bind review to candidate and contract. Carry forward exact APIs, deviations, evidence and outstanding constraints, not the previous session. After all required tasks, recheck the integrated tree and independent goal review. Create bounded remediation for rejected evidence; no automatic success on exhaustion.
- AUT4: On restart fence stale workers, inspect manifest, worktree and external observations and reconcile unfinished reservations and journal entries. Request fresh recovery advice only for ambiguous but inspectable cases. Safe continuation or known isolated restore must preserve all user and unpublished work. Otherwise block and report corrective steps. No duplicate commits or duplicate logical goals.
- AUT5: Persist pause, resume, stop and emergency interruption across restarts. Show inspected blockers, escalation and model selection reasons, verification decisions, usage, recovery and local branch results in CLI JSON. Test redaction and process cleanup.
- AUT6: Provide manual stable-candidate isolation instructions and repeatable simulation, chaos, model E2E and soak procedures. No implicit installation, promotion or upgrade. Human review remains required even after all evidence passes.

## Acceptance

| ID | Demonstration |
|---|---|
| A2.1 | Import a three-phase fixture and preserve phase order, required review, path guard and commit boundaries. Reject cyclic changes and unauthorized edits to required scope. |
| A2.2 | Script failure, progress, rejection, rate limit, fallback and exhausted escalation. Verify independent branch progress and eventual blocking without resetting budgets. |
| A2.3 | Crash after commit but before receipt. Recover once with same logical run. Unknown effects stay blocked. Simulate conflict between a user control and stale child completion. |
| A2.4 | Pass offline gates including F01–F15 and 10,000 simulated iterations. Provide evidence for bounded context, ledger reconciliation and no orphan writers. |
| A2.5 | Generate an honest [readiness report](../quality/self-hosting-readiness.md) including explicit pending real checks. No promotion until all live and human gates pass. |

Not required: scheduled product mode, parallel graph execution, full artifact registry, remote delivery, semantic search, Pi UI or automated upgrades. [Implementation](02_impl_autonomous-engine.md).
