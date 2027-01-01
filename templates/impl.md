# <Feature> implementation

status: draft
Spec: <companion spec filename>

## Phase order

1 → 2

Phase ids are stable (digits plus at most one short letter suffix, e.g. `0`, `2R`, `11b`); document order is execution order. New plans normally start at 1.

## Cross-cutting rules

<Repository conventions, scope exclusions, security boundaries and shared gates.>

Adaptive option: only if adaptive execution is approved, add exactly one fenced `looper-phase` JSON block (version 1) to each phase below — files, objectives with check refs, checks, limits — and start with `init --adaptive`. See references/workflow.md#adaptive-mode-protocol-v1. Without that approval, add no such block.

Phase kinds and handoffs: a phase may declare `Kind: evidence` (a read-only probe or external check on the unchanged tree: claim with no files, submit, independent review, record the checked HEAD, no commit) or `Kind: gate` (stop for an explicit user decision: `next` returns `await-user` until the approval is recorded; no commit). The default is `Kind: change` (one commit). A phase may also declare `Depends on: 1, 3` with earlier phase ids whose handoffs `next` must return alongside the last phase's handoff. Evidence and gate phases are legacy-only (no adaptive manifest).

## Phase 1 — <First buildable outcome>

Objective: <requirement IDs and observable behavior>
Kind: change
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
Kind: change
Depends on: 1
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
