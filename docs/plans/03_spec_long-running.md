# M3 specification — Long-running loops

**Outcome:** A user can leave a maintenance loop running for days without one ever-growing model context, duplicate scheduled work after sleep or an unbounded queue. Builds on M2 control, leases and recovery. No dependency on self-hosting approval.

## Inputs and effects

1. Add `scheduled` and `continuous` to the existing goal engine. Scheduled requires exactly one interval or cron expression and a defined zone. Fixed rate and missed/overlap coalescing are defaults. Support fixed delay after completion, skip and capped replay for downtime, skip and bounded FIFO for overlap. Reject incompatible combinations and invalid schedules before confirmation. Parallel overlap remains unavailable until M6; do not secretly serialize a requested parallel policy.
2. Persist trigger keys, next eligibility, skipped counts, queue capacity, run outcomes and resumable control state. One run can contain multiple iterations. Waiting on a timer, quota or an empty continuous backlog consumes no inference. Persist a bounded replenishment rule for the continuous backlog and a minimum recheck delay. A successful scheduled run need not produce changes. A successful goal terminates its loop.
3. Enforce [scheduler semantics](../architecture/scheduling.md), including clock rollback, DST, reboot, paused slots, renewable hour/day windows and hard parent limits. Surface each next wake reason. Passive OS behavior: no sleep suppression. Continue unrelated eligible work under fair admission. Basic weighted dispatch precedes M7 pressure controls.
4. Activate `reuse` and `hybrid` session strategies alongside `fresh`. Scheduled defaults fresh, other modes hybrid for new snapshots. Rotation uses usage, count, stuck, compaction and recovery triggers. Persist checkpoint before replacing a healthy session. Failure to checkpoint falls back to M2 recovery. Never carry an implementer into reviewer context.
5. Implement [L0–L4 assembly and scoped retrieval](../architecture/memory.md) with SQLite FTS5, path/dependency metadata, branch validity, bounded previews, controlled promotion, source references, consolidation and invalidation. Worker access is through typed paginated memory tools. No mandatory embeddings. Handle missing FTS5 as a capability error, never unbounded history injection.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A3.1 | With a five-minute interval and an 18-minute run, default overlap starts one pending run at finish; fixed delay waits five more minutes. A 32-tick absence creates one catch-up by default. All alternatives have asserted counts and overflow records. |
| A3.2 | Simulate a month covering pauses, clock jumps, DST transitions, restart while pending and window resets. No duplicate key or bypassed budget. Verify F16. |
| A3.3 | In 10,000 iterations with fixed required input, assembly stays within the same configured ceiling. Demonstrate reuse, threshold rotation, compaction recovery, invalidated evidence, missing cost and mandatory content too large. |
| A3.4 | Test exact code identifier retrieval, relevant dependency ranking, provenance, unmerged conditional knowledge and cross-project isolation (F17). Global promotion without explicit user action fails. |
| A3.5 | Run an unattended scheduled fixture and bounded continuous backlog through a real restart. Inspect CLI run history and next wake. No work after stop; no inferred progress while sleeping. |

Exit requires earlier offline suites plus clock, retrieval, session and queue regressions. Migration preserves M2 fresh/local snapshots. No model-cost claims from simulation. [Outline](03_impl_long-running.md).
