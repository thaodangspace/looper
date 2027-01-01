# Working in Looper

This repository is one portable agent skill. Work only inside Looper, never change `pi-stuff`, its submodule pointer or the user's installed skills, services or accounts. No publishing, pushing, installation or promotion as a side effect. Keep development under `~/.looper-dev` and use disposable homes and Git repositories for tests.

## Read in order

1. [Roadmap](docs/roadmap.md), [architecture](docs/architecture/overview.md), [invariants](docs/quality/invariants.md).
2. [SKILL.md](SKILL.md) and the [controller contract](references/workflow.md). For an explicit implementation plan, read its specification, cross-cutting rules and current phase only. The former daemon and RPC plans are retired. Stop on contradictions rather than silently dropping requirements.
3. Check branch, HEAD and dirty paths inside Looper. Implementation requires an explicit task. Commit an approved documentation baseline before running implementation phases.

## Execution contract

- One fresh implementer, one independent verification and one parent-owned scoped commit per phase. Never run simultaneous writers. Capture the bounded result, close settled children and stop on failed gates. Child agents never commit. Do not run an active skill against its own changing scripts; use an independent immutable copy.
- Record phase SHA and date externally after the commit. The skill uses a worktree ledger and read-only plans. For a separate plan-runner process requiring `Locked at: <sha> — <date>`, add markers after the phase commit, carry them in the next scoped or final ledger commit and never amend referenced commits. Do not mix the two workflows.
- Source, tests, comments, commits, docs and operational labels in English. Respect the user's language in goals and reports. Strict TypeScript ESM, Node 24 LTS, pnpm 10. Keep the eight private script workspaces on one version. No runtime install, agent SDK, daemon or service. Native operations belong in the harness references, not model-specific code in the controller.
- Keep domain transitions pure. Inject IDs, time and effect observations. Validate external data. Never execute plan or model text as commands. Do not record secrets or private reasoning. Include negative controls and deterministic replay where relevant.
- Use the exact gates of the approved task and run `pnpm check` from this root for the full offline suite. See [testing](docs/quality/testing-strategy.md). No live provider or persistent service without explicit opt-in; state skipped checks as unproven.
- Update affected workflow contracts, decisions, roadmap and evidence together. Preserve decision IDs. Do not infer readiness from a historical test result.
