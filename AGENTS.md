# Working in Looper

This repository is the unit of work. Do not change `pi-stuff`, update its submodule pointer, install services, publish, push or promote a release as a side effect of a phase. Keep development under `~/.looper-dev`; tests use disposable homes, repositories and local remotes, never the user's daemon or accounts.

## Read in order

1. [Roadmap](docs/roadmap.md), [architecture](docs/architecture/overview.md) and [invariants](docs/quality/invariants.md).
2. The chosen `docs/plans/NN_spec_*.md` and the matching `NN_impl_*.md` cross-cutting rules and current phase only. Follow its references; verify the actual package exports before extending them. The specs describe required behavior, the plan describes a route. Stop on contradictions rather than silently dropping a requirement.
3. Check branch, HEAD and dirty paths **inside Looper**. A first documentation commit is required before running implementation phases. M3–M8 outlines are not executable plans.

## Execution contract

- No implementation without an explicit task. For plan-runner: one fresh implementer, one independent verification, one scoped commit by the parent, then close the child. Never run simultaneous writers in this checkout. Child reports paths, API, evidence, deviations, risks and carry-forward details; it never commits. Stop on red gates.
- Parent records phase SHA/date in an external run ledger. Append `Locked at: <sha> — <date>` under the phase **after** its commit. Carry these documentation-only edits in the next scoped commit or a final ledger commit; never amend a referenced SHA. An absent marker means not locked. Check Git history if a marker was interrupted.
- Source, tests, comments, commits, documents and operational labels in English. Respect user language in goals and conversational reports. TypeScript strict ESM, Node 24 LTS baseline, pnpm 10 workspaces. Keep eight packages on one version. No SDK in core or daemon; no database in clients. Validate every process boundary. Keep selectable providers behind ports.
- No hidden time, randomness, network, SDK or filesystem in domain logic. Inject clock, ID source and effects. Tests must include negative cases and deterministic replay where relevant. Do not record secrets or private model reasoning. Do not pass raw model text as executable control input.
- Use the phase's exact verification commands from repository root. They are **future gates**, not currently installed scripts. Run the full offline suite at milestone end; real providers and persistent services require explicit opt-in. Record skipped checks as unproven. See [testing](docs/quality/testing-strategy.md).
- Update affected ADRs, specs, roadmap and evidence together when an approved design changes. Preserve decision IDs. Never mark readiness by inference or let a development worker upgrade its controller.
