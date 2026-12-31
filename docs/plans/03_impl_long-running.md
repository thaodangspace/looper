---
title: Looper M3 long running
milestone: M3
spec: 03_spec_long-running.md
status: outline-only
---
# M3 outline — not executable

## Phase order

1. Extend run/trigger/window records and configuration. Migrate prior snapshots unchanged. Gate: restore an M2 fixture and preview valid/invalid schedules.
2. Implement calendar and continuous sources in core, with scheduler cursor and transactional queue recovery in daemon. Gate: A3.1–2 plus deterministic replay of F16.
3. Add renewable ledgers, weighted eligibility and provider wakeups. Gate: one slot shared by competing loops, rollover and paused loop race.
4. Extend the worker adapter for compatible reuse and hybrid rotation. Gate: A3.3 with real SDK fixture, no lost handoff on child replacement.
5. Add scoped memory store, FTS5, bounded retrieval tools, consolidation and invalidation. Gate: A3.4/F17 including stale and cross-project negatives.
6. Expose run history and wake explanations to CLI. Gate: A3.5 and all prior offline gates. Record new protocol and migrations for M4.

## Cross-cutting rules

[Spec](03_spec_long-running.md) governs scope. Before execution inspect M2 receipts, budget API and session lifecycle; choose a tested timezone library, set concrete queue limits, expand each phase to exact files and commands, and independently review. No parallel writers, semantic service or new Git policy here.
