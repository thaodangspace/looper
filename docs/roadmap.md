# Looper roadmap

Looper has one delivery unit: [the native skill](../SKILL.md) with its scripts and references. The [workflow contract](../references/workflow.md) is the specification. There is no second roadmap of milestone specs and implementation plans.

| Scope | Status |
|---|---|
| Ordered phase indexing, explicit claims, bounded handoffs and reviews, exact staged tree, local commit receipt and restart reconciliation | Implemented in the scripts; [offline coverage](quality/testing-strategy.md) |
| Native Pi and Claude Code delegation | Instructions supplied; independent live sessions still need validation |
| Follow-up research | Evaluate real plan compatibility, quality of failure feedback and cross-session recovery before expanding the controller |

Unattended scheduling, an autonomous driver, managed agent processes, model spending limits, a dashboard, remote delivery and retrieval services are not part of this skill. Reintroducing them requires a separate explicit decision. No service migration or promotion is implied. See [why the previous plans were removed](decisions/skill.md).
