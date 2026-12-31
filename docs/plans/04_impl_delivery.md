---
title: Looper M4 delivery
milestone: M4
spec: 04_spec_delivery.md
status: outline-only
---
# M4 outline — not executable

## Phase order

1. Define provider DTOs, delivery aggregate, policy migration, `gh` capability checks and a scripted fake. Gate: A4.1 and old local snapshots unchanged.
2. Build delivery grouping, deduplication and branch allocation with operation intents. Gate: A4.2 plus independent bare-remote assertions.
3. Add base sync, conflict handling and refreshed evidence. Gate: changed base between review and merge cannot retain stale approval.
4. Implement crash-safe draft publication, updates and monitoring cursors. Gate: A4.3 including lost acknowledgement for PR creation.
5. Wire trusted feedback, revision limits, CI remediation and auto-merge guards. Gate: A4.4–5, F18 and offline regression. Document unsupported hosting features explicitly.

## Cross-cutting rules

Refine against the M3 scheduling and M2 effect APIs. Inventory installed `git`/`gh` capabilities and protection semantics before specifying commands. No production remote in tests. No implicit merge. [Spec](04_spec_delivery.md).
