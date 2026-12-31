---
title: Looper M6 workflows
milestone: M6
spec: 06_spec_workflows.md
status: outline-only
---
# M6 outline — not executable

## Phase order

1. Add scoped template catalog, scalar parameter schema, safe export and dry-run. Gate: A6.1 with no dispatch effects.
2. Compile named steps and bounded references to the existing task graph. Gate: generated/imported parity and immutable skeleton negatives.
3. Implement artifact version storage, publication transactions, output validation and read/materialization tools. Gate: A6.4 including tampering and expiry.
4. Enable scheduler run slots and parallel worker slots independently. Allocate fenced worktrees and a serialized integration queue. Gate: A6.2–3 and real Git conflicts.
5. Apply version-aware invalidation before promotion and reconcile pending external effects. Gate: A6.5/F20, single-slot regression and replay after crash.

## Cross-cutting rules

Refine after inspecting M2 plan IDs, M3 knowledge provenance, M4 branches and M5 amendments. Specify maximum graph size, expansion depth, queue overflow and artifact size policy before coding. Reuse the engine and existing receipt semantics. [Spec](06_spec_workflows.md).
