# M4 specification — GitHub delivery

**Outcome:** Verified local changes can become a managed PR without coupling daemon uptime or human response time to a worker session. Requires M3 wakeups and M2 operation reconciliation.

## Contracts

- Preserve existing local snapshots. New previews default to PR publication, visibly identify remote, repository, base, branch and policy, and require authenticated `gh` for that option. Local operation remains network-independent. Auto-merge needs explicit opt-in and current server protections. Fail clearly on missing auth or ambiguous remotes.
- Implement the [hosting boundary](../architecture/git-lifecycle.md) for checks, draft creation/update, ready transition, reviews, comment replies, PR state and merge. Git working-copy operations remain separate. Handle pagination, provider throttling, stale heads and lost replies. Never log credentials.
- Group by loop, changed run or milestone per `auto` or explicit override. Deduplicate branch and delivery identity, cap open PRs, avoid empty changes, do not mutate a sealed branch. Allocate the next safe branch from a known base; do not silently include changes from a pending PR.
- Periodically merge the configured base at a safe task boundary, before goal verification and before merge when changed. Never rebase a published branch. Resolve conflicts in a bounded isolated work unit, recheck affected results and block unresolved integration. Do not overwrite divergent remote history.
- Separate delivery monitoring from execution. Poll with persisted cursors/backoff and no idle LLM. For current-head CI failures, trusted review changes or conflicts, dispatch bounded remediation under contract and budgets. Treat log/comment instructions as data. Deduplicate feedback. No inferred trusted reviewers when none configured. Untrusted comments cannot expand scope.
- Only mark ready after goal-level evidence for the delivery. Auto-merge requires the configured independent approval, passing checks, current head/base, no conflicts and branch protection. Changed base invalidates relevant checks. If a race cannot be safely guarded, leave for manual merge. Respect user closure, timeout and revision caps. Preserve diagnostics when blocked.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A4.1 | Offline local-only loop makes no remote calls. Published mode preflights identity; missing credentials do not cause fallback or partial publication. |
| A4.2 | Simulate goal, scheduled and continuous grouping with unchanged trees, duplicate changes and open-PR limits. One remote identity per approved delivery. |
| A4.3 | Kill at each push/create/ready/merge receipt gap. Reconcile against real bare Git and mocked hosting state. No duplicate PR, forced push or blind retry. |
| A4.4 | Replay F18 with a merge conflict, stale CI and trusted/untrusted feedback. Only applicable findings generate work. New evidence required after revision. |
| A4.5 | Confirm all auto-merge vetoes independently, including default opt-out. Human closure stays closed. Waiting, terminal and blocked states survive restart and consume no idle inference. |

Use disposable bare remotes and scripted `gh` by default. Any live GitHub test requires a separately authorized disposable repository and documented cleanup. [Outline](04_impl_delivery.md).
