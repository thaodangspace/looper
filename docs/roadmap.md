# Looper roadmap

Looper has one delivery unit: [the native skill](../SKILL.md) with its references, templates and scripts. The [controller contract](../references/workflow.md) governs execution. [D58](decisions/skill.md#d58--one-skill-from-research-through-review) defines the boundary with planning and human review.

| Scope | Status |
|---|---|
| Research, specification, planning and draft recovery | Parent instructions and Markdown templates; no draft database |
| Interactive and continuous reviews, plan revisions | Parent policy and manual handoff; no automatic migration or stored consent |
| Ordered phase indexing, explicit claims, bounded handoffs and reviews, exact staged tree, local commit receipt and restart reconciliation | Implemented in the scripts; [offline coverage](quality/testing-strategy.md) |
| Native Pi and Claude Code delegation | Instructions supplied; independent live sessions still need validation |
| [Adaptive tasks inside a phase](architecture/adaptive-execution.md) | Implemented as opt-in protocol v1 (`init --adaptive`): strict per-phase manifests, claim-fenced idempotent task checkpoints, snapshot deltas, parent decisions/retry, and exact objective/check coverage, with offline CLI-fixture coverage in `tests/adaptive.test.ts`. Live native checkpoint reporting still needs per-harness validation. |
| Stable phase IDs (`0`, `2R`, `11b`), in-run plan `amend` with digest approval and completed-phase immutability, and add-only legacy scope `extend` | Implemented (D60): IDs in `next`/`status`/receipts with number-only replay, `amend-preview`/`amend` for pending phases (adaptive contract recalculated, `extend` refused there), and offline CLI-fixture coverage in `tests/batch2.test.ts`. Live harness exercise still pending below. |
| Follow-up validation | Exercise actual approval pauses, repair, external plan conversion and cross-session recovery in each harness |

Unattended scheduling, an autonomous driver, managed agent processes, model spending limits, a dashboard, remote delivery and retrieval services are not part of this skill. Reintroducing them requires a separate explicit decision. No service migration or promotion is implied. See [why the previous plans were removed](decisions/skill.md).
