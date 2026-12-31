# Self-hosting readiness

**Status: NOT EVALUATED. Level 0 only.** M2 is the earliest evaluation point, not approval. Record evidence links for one candidate commit and environment. Re-evaluate affected gates on change. Missing, skipped, stale or fabricated evidence is not a pass.

- [ ] At least 10,000 simulated iterations with no invariant violations. Attach seeds, replay commands and counters. Demonstrate bounded fresh handoff at the beginning and end, without M3 retrieval.
- [ ] All critical F01–F15 scenarios pass, with no unresolved duplicate operations, inconsistent transitions, orphan tasks or zombie workers. Use real child termination and local Git interruption in addition to mocks.
- [ ] Repeated exhaustion and late receipts demonstrate no new admission over budget. All unresolved charges are explained and fenced.
- [ ] Dirty user files, unpublished loop changes and interrupted checkpoints remain recoverable. No real remote publication or stable runtime modification in bootstrap tests.
- [ ] Pause, resume, stop and emergency shutdown work from a separate CLI during active work and after restart.
- [ ] Negative verification cases cannot complete on a worker claim, failed required check, stale evidence or missing reviewer.
- [ ] At least 24 actual elapsed hours of continuous bounded execution with sampled resource trends and no unresolved leaks. Use repeated disposable goal fixtures; the M3 continuous product mode is not required. Document model versus scripted coverage.
- [ ] At least three distinct real coding tasks completed with authorized Pi models, disposable Git projects, independently checked changes and recorded usage. No scripted substitute.
- [ ] Human reviews the candidate, failed and skipped evidence, blast radius, selected local-only profile and rollback path. Record explicit promotion decision, scope and date.

## Trust levels

| Level | Allowed use after human authorization |
|---|---|
| 0 | Pi and plan-runner develop M0–M2; Looper only under test. |
| 1 | A stable candidate assists with a small task; human inspects every change. |
| 2 | Supervised single phase, independent verification before acceptance. |
| 3 | Several ordered phases under an approved milestone plan. |
| 4 | Continuous backlog work and PRs after those features ship and their gates pass. |

No automatic promotion. Each level requires a new user decision. On data loss, privilege drift, stale verification, unowned writers or repeated unexplained failures, stop self-hosted execution and return to supervised diagnosis. Promote releases manually, outside the worker workspace. A separate stable snapshot and dev home are required even before M7 automates release management.

Evidence entry template: `candidate SHA | environment | gate | command/seed | observed result | artifact | verifier | date | limitations`. Keep secrets out of attachments. A failed gate blocks self-hosting, not further human-led engineering.
