# <Feature> implementation

status: draft
Spec: <companion spec filename>

## Phase order

1 → 2

Phase ids are stable (digits plus at most one short letter suffix, e.g. `0`, `2R`, `11b`); document order is execution order. New plans normally start at 1.

## Cross-cutting rules

<Repository conventions, scope exclusions, security boundaries and shared gates.>

Adaptive option: only if adaptive execution is approved, add exactly one fenced `looper-phase` JSON block (version 1) to each phase below — files, objectives with check refs, checks, limits — and start with `init --adaptive`. See references/workflow.md#adaptive-mode-protocol-v1. Without that approval, add no such block.

## Phase 1 — <First buildable outcome>

Objective: <requirement IDs and observable behavior>
Depends on: <baseline assumptions>
Files: <literal paths to create, modify or delete, including tests>
Exclusions: <paths or behavior reserved for later phases>
Effort: <S/M/L/XL>

### Steps

1. <Change with exact interfaces and defaults.>
2. <Add positive tests and a negative control.>

### Verification

- <Focused check, expected result and mapping to the objective.>
- <Negative control and expected failure behavior.>

## Phase 2 — <Integrated outcome>

Objective: <remaining requirement IDs and observable behavior>
Depends on: <Phase 1 interface and defaults>
Files: <literal paths including tests and documentation>
Exclusions: <out-of-scope changes>
Effort: <S/M/L/XL>

### Steps

1. <Integrate the earlier outcome and cover failure cases.>
2. <Update affected documentation and evidence.>

### Verification

- <Focused checks, expected results and negative control.>
- <Full offline suite in repository order and expected results.>
- Review the integrated change from the initial base through the final uncommitted candidate against the spec.
