# Documentation map

This is a target design, not a report of shipped features. [Vision](vision.md) → [glossary](glossary.md) → [roadmap and all milestone pairs](roadmap.md). Begin execution with the repository [agent instructions](../AGENTS.md).

## Reading paths

- Why: accepted [execution decisions 1–17](decisions/0001-runtime.md), [operations 18–35](decisions/0002-operations.md), [product and delivery 36–55](decisions/0003-product.md). The numbered rows preserve choices, alternatives and costs. Decision 56 authorized documentation only.
- Runtime: [overview](architecture/overview.md), [domain model](architecture/domain-model.md), [state machines](architecture/state-machines.md), [execution engine](architecture/execution-engine.md), [worker runtime](architecture/worker-runtime.md).
- Durable operations: [persistence](architecture/persistence.md), [scheduling](architecture/scheduling.md), [memory and artifacts](architecture/memory.md), [Git lifecycle](architecture/git-lifecycle.md).
- Interfaces: [protocol](architecture/protocol.md), [configuration](architecture/configuration.md), [interaction](architecture/interaction.md), [service lifecycle](architecture/service-lifecycle.md).
- Evidence: [invariants](quality/invariants.md), [test strategy](quality/testing-strategy.md), [failure scenarios](quality/failure-scenarios.md), [self-hosting checklist](quality/self-hosting-readiness.md), [design review](quality/design-review.md).

## Authority

Decisions record intent; invariants constrain every milestone. Architecture defines shared contracts and milestone specs define observable behavior. Plans and examples cannot override those contracts. Numerical examples are tuning candidates unless explicitly identified as a default or gate. Proposed wire names, package files and command names in plans are initial engineering contracts, not existing APIs. Resolve discrepancies before implementation; revise all affected references and keep a reason in the decision record.
