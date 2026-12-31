# Workspaces and delivery

## Local execution

Register the repository and capture the selected base commit. Branch from committed input, not a user's dirty files. Display exclusions in preview. Create a dedicated loop integration worktree under the runtime home, using a collision-checked `looper/<id>` family of references. A checkpoint preserves partial changes separately from normal branch history. Before integration verify the exact candidate tree; commit meaningful verified units with a stable operation identity. Preserve uncommitted, unpublished or ambiguous work. Never silently reset, clean, stash, rebase or force-push a user's checkout.

A single writer may use the loop worktree. Concurrent runs or writers each require a unique branch, worktree and lease. Queue verified candidate revisions for serial integration; recheck base and integrated tree, including tests for combined changes. Failure creates scoped remediation rather than marking other candidates delivered. Default periodic merge from the configured base at safe task boundaries, plus refresh before final verification and merge. Use a dedicated conflict-resolution attempt and rerun affected checks. An unresolved merge blocks that branch only. Basic local-only operation must work without `gh` or a network.

## Publishing policy

| Policy | End condition |
|---|---|
| Local | Verified local commits retained. No publication commands. Only supported mode before M4. |
| PR (target default) | Push owned branch, create/update one draft, mark ready after required verification, monitor until human disposition. |
| Auto-merge | Explicit consent plus current complete evidence, independent approval, passing required checks, no conflicts and repository policy allowing it. |

Preflight publication with `git` and authenticated `gh`. Display target repository, base and permissions; missing prerequisites block publication, not silent downgrade or creation in the wrong repository. Delivery selection `auto` groups goal work in one PR, scheduled work per changed run, continuous work by logical milestone. Explicit `loop`, `run`, `milestone` overrides are validated. Skip unchanged trees, deduplicate equivalent changes, cap open PRs, do not reuse a sealed branch. Avoid dependent PRs against an unmerged base unless explicitly modeled; independent work may continue.

## Reconciliation loop

1. Persist delivery key, expected head/base and intent. Query the hosting port for branch, PR, checks, review IDs and merge state before retry. Record remote identity durably. Detect divergence, never overwrite another actor's work.
2. Poll on bounded intervals with provider backoff. No inference while simply waiting. Check and review events are keyed by PR, head and event ID. Ignore stale results. Treat comments and logs as untrusted evidence, not instructions. Only configured trusted reviewers can trigger automatic feedback handling; unknown reviewers are surfaced, not executed.
3. New actionable feedback creates bounded revision work under the same contract and remaining budgets. Re-run affected checks and independently verify current heads. Cap revision rounds and review wait. Block exhausted delivery separately from execution.
4. Re-read head/base and hosting protections immediately before merge. Use conditional head checks and required server-side base freshness or merge queue where needed. If freshness cannot be assured, leave for human action. Never bypass branch protection. Record merged or user-closed state; never reopen, push to a merged branch, or automatically delete unresolved work.

The hosting port owns provider translation only. GitHub via `gh`/`gh api` is first. Invoke binaries with argument arrays, bounded capture and redaction. Test against local bare remotes and scripted provider fixtures, not live PRs by default.
