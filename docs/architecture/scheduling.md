# Scheduling, capacity and budgets

Persist nominal due time, zone, last evaluated cursor, pending keys, active runs and next eligibility. Wall time governs calendar deadlines; monotonic elapsed time guards a live attempt. Reconstruct conservatively after restart. Use explicit instants as keys, not formatted wall strings. For cron, document the selected timezone library and test skipped and repeated local times; proposed policy skips nonexistent local instants and distinguishes repeated instants by offset. Clock rollback must not duplicate accepted keys or reset spent budget.

## Trigger policies

- Goal: one resumable logical run. Scheduled: interval or cron, fresh run per admitted trigger. Continuous: repeated bounded runs from a rolling backlog, backoff on no work. Goals inside a scheduled run define that run's completion; the schedule needs a separate stop condition.
- `fixed_rate` (default) uses nominal slots. `fixed_delay` starts the next interval after completion; it cannot overlap itself. Reject fixed delay with cron or incompatible overlap options.
- Wake/restart: classify missed ticks first as `skip`, `coalesce` (default one catch-up with missed count), or `replay` up to a configured bound. Persist suppression counts and cursor even when no run starts. A deliberate user pause suspends admissions; resume advances past paused slots unless explicitly asked to replay.
- Apply overlap separately: `skip`, `coalesce` (default one pending), bounded `queue` with observable overflow, or `parallel` only with distinct workspaces and available run slots. A full parallel pool defers within the configured bound. Never multiply pending work on restart. Combine budget and slot checks at admission; do not spend while awaiting a slot.

Example: 10:00 start, 5-minute fixed rate, finish 10:18. The 05/10/15 ticks give **one** pending run at 10:18. The next nominal slot is 10:20; fixed delay instead would schedule 10:23. Sleeping through 32 ticks admits at most one catch-up by default. Exhausted budget still wins.

## Dispatch

Filter by desired state, dependencies, recovery fences, deadlines, workspace exclusivity, provider availability, worker capacity and budgets. Select with weighted fairness and aging (initial critical/high/normal/low weights 8/4/2/1). Charge service for all roles and reserve interactive headroom only within the same caps. Limit runs per loop separately from workers per loop (default one implementation worker) and global/provider slots. Parallel reads require isolated snapshots or stable revisions. Serialize integration and verify the result.

Sustained CPU or memory pressure reduces new admissions, not existing priority victims. This is advisory backpressure, not OS isolation. No sleep prevention, battery or thermal policy. Provider throttling is scoped: select an authorized fallback or wait for the reset with bounded retry backoff. Unrelated providers remain eligible.

## Budget accounting

A ledger entry names scope, window ID, dimension, assignment, request attempt and deduplication key. Use integer token counts and fixed-point currency; distinguish input, output, cache, estimates, known billed amounts and unknowns. Include planning previews, diagnostics, reviews, supervisors and failed requests, even if no task finishes. Pre-loop work uses a draft ID and global admission; attribute accepted draft usage once, never double-charge.

For each enabled constraint, `spent + outstanding + requested <= limit` must hold before reservation. Reserve all applicable dimensions, lease and dispatch intent atomically or none. Recheck before extending work; use conservative maxima when available. Settle each receipt once, charge actual usage even on late/stale results, release proven unused amounts, keep unresolved estimates reserved pending reconciliation. Unknown cost is not zero: for a hard money cap require a defensible upper bound or hold admission. An overrun halts further admissions, not accounting.

Iteration exhaustion → handoff or abort. Hour/day exhaustion → wait for the applicable next window; lifetime exhaustion → require user extension; global exhaustion holds affected loops. Attribute an in-flight request to its reservation window and reconcile there even across reset. Preserve hard parent caps across retry, split and fallback. A user pause or stop outranks automatic wake.
