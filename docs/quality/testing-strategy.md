# Test strategy

The following commands are planned interfaces. A script must fail on missing test files, skipped mandatory cases or unavailable required infrastructure. Never replace a gate with a success-only placeholder.

| Layer | Entry and first milestone | Observable oracle |
|---|---|---|
| Unit | `pnpm test` M0 | Reducer output, guards, schema negatives and package boundaries, fully offline. |
| Simulation | `pnpm test:simulation` M0 | Replayable command/event histories, invariant assertions after each transition. |
| Integration | `pnpm test:integration` M0 | Temporary SQLite, real subprocess/socket, then local Git and Pi adapter fixtures. |
| Chaos | `pnpm test:chaos` M0 | Deliberate process termination and restart at named barriers. |
| E2E | `pnpm test:e2e` M1 | Explicit opt-in, authorized model, budget and disposable repository; validate final tree and evidence, not prose. |
| Soak | `pnpm test:soak` M2 | Real elapsed uptime, resource trend, repeated bounded tasks, restarts, orphan and ledger checks. |
| Dogfooding | After M2 approval | Compare actual local changes to assigned phase, verify independently and record human assessment. |

## Harness contract

Use Vitest with independent suite globs. Make a failing fixture for each guard and verify the relevant invariant is what failed. Inject monotonic and wall clocks, deterministic IDs, a scripted worker, provider quota state and an effect interpreter. Simulation advances logical time to the next event, caps steps, records seeds, inputs and minimal replay traces. No sleeps, ambient credentials or network in deterministic suites. Distinguish mocked scheduling from a real process kill. Check blocked states as useful outcomes rather than waiting forever.

Integration tests allocate short temporary socket paths, their own Git identity/config/hooks, disposable remotes and owned process groups. Use barriers instead of racing timeouts. Inspect process trees, actual trees, ledger rows and events after restart. Include the exit path in teardown even on test failure. Test migration from every supported schema with backup restoration. Run real OS service tests only in disposable user environments; a simulated service manager is not proof of platform behavior.

Opt-in tests require explicit environment consent, a named non-production account/model, a bounded cap and redacted evidence output. Keep them separate from offline CI. For soak, sample memory, handles, queue sizes, disk and unreconciled receipts on a fixed cadence; report trends and expected bounds declared before the run. Acceleration never counts as a real 24-hour pass.

## Candidate identity and isolation

Before committing a phase, record base revision and changed-path digest for provisional checks, not a guessed future commit. After the phase commit and documentation locks, the parent selects an immutable candidate SHA. Use a disposable detached checkout or independent clone at that SHA, a frozen install and a build from scratch. Keep the source checkout, including uncommitted changes and lock edits, out of the candidate. Rerun the required suites and collect evidence outside that checkout. A subsequent evidence-only commit names the tested candidate; a changed implementation requires requalification.

Do not trust an ambient development shell as a fixture. Scrub Git index/worktree overrides, provider credentials and package hooks not required by the fixture. Set explicit temporary HOME, Looper home, Pi resource paths and disposable repository root. Verify paths and actual HEAD before running a worker. Use a separate dirty test checkout to prove its original index, tracked/untracked bytes and branch are unchanged. Live tests receive specific approved provider access, never the whole parent environment.

## Milestone exit

Record commit, clean baseline, OS, Node/Pi/pnpm versions, suite names, arguments, seed, counts, skipped cases, duration, artifacts and responsible verifier. Run build and typecheck, all introduced offline suites, then applicable approved live checks. Review deviations and new risks, update the next plan and re-run affected gates. A milestone may deliver code without self-hosting clearance. See [readiness](self-hosting-readiness.md).
