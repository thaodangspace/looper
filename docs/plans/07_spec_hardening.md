# M7 specification — Production hardening

**Outcome:** A user explicitly installs a durable service, observes and upgrades it without depending on Pi, and safely bounds host resource use over long unattended runs. Requires M0–M6, particularly worker isolation, journal and artifact references.

## Contracts

1. Implement [service lifecycle](../architecture/service-lifecycle.md) for per-user macOS LaunchAgent and Linux user service. Explicit install, status, start, stop, restart and uninstall with diagnostics. Installation and update are not side effects of package discovery. Health exposes liveness, recovery and readiness separately. Preserve homes and work on uninstall unless separately authorized.
2. Package matching immutable releases, a version manifest and separate dev/stable homes. Upgrade dry-run, graceful drain, timeout cancellation, explicit forced interruption, verified consistent backup, exclusive migration and health-checked resume. Enforce protocol/schema compatibility. Rollback cannot silently discard data. Restart at each upgrade boundary with one writer and retained evidence.
3. Complete weighted fair scheduling, provider caps, aging and backpressure across roles, workers and loops. Preserve default single implementation writer per loop unless overridden. Respect absolute budgets and interactive requests within caps. Pressure delays admission rather than killing low-priority work. No battery policy or sleep assertions.
4. Complete full observable transcript and trace/usage/export queries by loop, run, task, worker, model and time. Include observed versus estimated costs, retries, reviewer outcomes, rotations, context, recovery, quality and intervention metrics. Missing samples and retained summaries are explicit. Enforce redaction and bounded pagination on all surfaces.
5. Enforce [retention and disk pressure](../architecture/persistence.md). Expose storage attribution, archive, pin/unpin, scheduled cleanup and dry-run. Preserve references, unpublished work, incomplete effects, active worktrees, required recovery files and release backups. Recheck protection at deletion and prove crash-safe resumption. Stop affected admissions and notify locally when no safe reclamation remains.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A7.1 | Supervised login, restart, deliberate stop and uninstall tested independently per advertised platform in disposable environments. No stable/dev collision; Pi reload has no service effect. |
| A7.2 | Rehearse successful upgrade, timeout, forced interruption, stale binaries, failed migration and post-migration incompatibility. No double owner, silently restored data or unintended loop resume. |
| A7.3 | Saturate mixed priorities and providers over many windows; demonstrate progress for eligible low-priority work, hard-cap compliance, pressure backoff and unrelated provider availability. |
| A7.4 | Reconcile exported trace aggregates with ledger facts including duplicate/unknown usage. Show retention markers and absent credential canaries. |
| A7.5 | Inject pinned files, corrupted manifest, insufficient free space and GC/upgrade crash (F21). Re-run cleanup idempotently, keep protected content, report manual recovery paths. |

Repeat soak and regression under the candidate release. Expose platform gaps rather than claiming support from a fake service manager. [Outline](07_impl_hardening.md).
