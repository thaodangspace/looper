---
title: Looper M7 hardening
milestone: M7
spec: 07_spec_hardening.md
status: outline-only
---
# M7 outline — not executable

## Phase order

1. Freeze version manifest, service installation and ownership behavior. Gate: A7.1 via simulated managers then opt-in disposable OS users.
2. Implement drain state, restoration rehearsal, immutable promotion and compatible rollback. Gate: A7.2/F21 with faults at each durable boundary.
3. Finish pressure sampling, fair dispatch and per-provider limits. Gate: A7.3 under seeded saturation and mixed account availability.
4. Complete redacted transcripts, query indexes, aggregate rollups and exports. Gate: A7.4 with ledger reconciliation and canary scans.
5. Implement reachability-based retention, pinning, dry-run, archive and bounded cleanup. Gate: A7.5, power-loss recovery and a full release soak.

## Cross-cutting rules

Refine only after inspecting actual schemas, worker packaging and supported service managers. Separate fake-manager CI from real installation tests. Preserve a manual recovery path independent of the service executable. No automatic stable promotion. [Spec](07_spec_hardening.md).
